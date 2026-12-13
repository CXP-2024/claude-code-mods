import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type {
  Autodl,
  AutodlInstance,
  Colab,
  ColabAccount,
  Credit,
  CreditLot,
  GcpAccount,
  Snapshot,
  Storage,
  StorageItem,
  Vm,
} from '../types'

const PANE = 'gcp-billing'
const POLL_MS = 60_000
const WARN_HOURS = 1

// GCP 的状态按号（gcloud 配置名）分开存。
const accountsAtom = atom({ plugin: 'gcp-billing', key: 'accounts' } as const, [], { shape: 'accounts-1' })
const snapshot = atom({ plugin: 'gcp-billing', key: 'snapshot' } as const, {}, { shape: 'snap-2' })
const nowAtom = atom({ plugin: 'gcp-billing', key: 'now' } as const, 0, { shape: 'now-1' })
const colabAtom = atom({ plugin: 'gcp-billing', key: 'colab' } as const, null, { shape: 'colab-3' })
const autodlAtom = atom({ plugin: 'gcp-billing', key: 'autodl' } as const, null, { shape: 'autodl-1' })
const storageAtom = atom({ plugin: 'gcp-billing', key: 'storage' } as const, {}, { shape: 'storage-3' })

// 机器本身的每小时单价（USD，不含磁盘和下行流量）。
// 来源：Google Cloud Billing Catalog，2026-11-09 查询；Spot 价每天浮动。
const PRICES: Record<string, number> = {
  'g4-standard-48|us-east1|spot': 1.43,
  'g4-standard-48|us-west1|spot': 1.43,
  'g4-standard-48|us-central1|spot': 1.68,
  'g4-standard-48|asia-east1|spot': 2.6,
  'g4-standard-48|us-central1|std': 4.5,
  'g4-standard-24|us-central1|spot': 0.94,
  'g4-standard-12|us-central1|spot': 0.47,
  'g4-standard-6|us-central1|spot': 0.23,
  'g2-standard-8|us-central1|spot': 0.51,
  // e2-standard-2 = 2 核 + 8 GB 内存，按需价，2026-12-13 查 Billing Catalog。
  // 外网 IP 另收 0.005/时，这里不算。
  'e2-standard-2|us-east4|std': 0.0755,
  'e2-standard-2|europe-west4|std': 0.0738,
}
// 磁盘按 GiB·月计，约 0.08 USD，折成每小时。
const DISK_PER_GB_MONTH = 0.08
const DISK_PER_GB_HOUR = DISK_PER_GB_MONTH / 730

const lastPart = (path: string) => path.split('/').pop() ?? path
const regionOf = (zone: string) => zone.replace(/-[a-z]$/, '')

function rate(vm: Vm): number | null {
  const key = `${vm.machine}|${regionOf(vm.zone)}|${vm.isSpot ? 'spot' : 'std'}`
  return PRICES[key] ?? null
}

function hours(vm: Vm, now: number): number {
  return vm.status === 'RUNNING' && vm.startedAt !== null ? Math.max(0, (now - vm.startedAt) / 3_600_000) : 0
}

function hm(h: number): string {
  const m = Math.floor(h * 60)
  return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`
}

const usd = (n: number) => `$${n.toFixed(2)}`

type Raw = {
  name: string
  zone: string
  machineType: string
  status: string
  lastStartTimestamp?: string
  scheduling?: { provisioningModel?: string; preemptible?: boolean }
  disks?: { diskSizeGb?: string }[]
}

// 多个 GCP 号：每个号是一个 gcloud 配置（gcloud config configurations），设了账号和项目的都会显示。
// default 显示为“号 1”，gcpN 显示为“号 N”，其他用配置名。加一个号（不影响当前激活的配置）：
//   gcloud config configurations create gcp2 --no-activate
//   gcloud auth login --configuration=gcp2
//   gcloud config set project <项目 ID> --configuration=gcp2
// 所有 gcloud 调用都带 --configuration=<名字>，从不切换激活的配置。
const CONFIG_RE = /^[a-z][a-z0-9-]{0,49}$/
const MAIN_CONFIG = 'default'

function labelOf(config: string): string {
  if (config === MAIN_CONFIG) return '号 1'
  const n = /^gcp(\d+)$/.exec(config)?.[1]
  return n !== undefined ? `号 ${n}` : config
}

async function listAccounts($: EngineInterface): Promise<GcpAccount[]> {
  try {
    const res = await $.process.run(
      ['cmd.exe', '/d', '/s', '/c', 'gcloud config configurations list --quiet --format=json(name,properties.core.account,properties.core.project)'],
      { timeoutMs: 45_000 },
    )
    if (res.exitCode === 0) {
      const raw = JSON.parse(res.stdout || '[]') as { name: string; properties?: { core?: { account?: string; project?: string } } }[]
      const found = raw
        .filter(c => CONFIG_RE.test(c.name) && c.properties?.core?.account && c.properties.core.project)
        .map(c => c.name)
        .sort((a, b) => (a === MAIN_CONFIG ? -1 : b === MAIN_CONFIG ? 1 : a.localeCompare(b, 'en', { numeric: true })))
      if (found.length > 0) return found.map(config => ({ config, label: labelOf(config) }))
    }
  } catch {
    // 列不出来就只查默认配置，错误会在它的查询里显示
  }
  return [{ config: MAIN_CONFIG, label: labelOf(MAIN_CONFIG) }]
}

// 项目没开 Compute Engine API 时 gcloud 会问要不要开（--quiet 让它按默认“不开”直接退出），
// 这不是故障：那个号开不了虚拟机，也就没有机器和磁盘费用。
const COMPUTE_OFF = '这个项目没开 Compute Engine API，开不了虚拟机，也没有机器和磁盘费用'
const isComputeOff = (stderr: string) =>
  /SERVICE_DISABLED|compute\.googleapis\.com\] not enabled|Compute Engine API has not been used/.test(stderr)

async function tickAccounts($: EngineInterface): Promise<GcpAccount[]> {
  const accounts = await listAccounts($)
  await update($, accountsAtom, () => accounts)
  return accounts
}

const GCLOUD =
  'gcloud compute instances list --format=json(name,zone,machineType,status,lastStartTimestamp,scheduling,disks[].diskSizeGb)'

async function poll($: EngineInterface, config: string): Promise<Snapshot> {
  const checkedAt = await $.clock.now()
  try {
    const res = await $.process.run(['cmd.exe', '/d', '/s', '/c', `${GCLOUD} --quiet --configuration=${config}`], { timeoutMs: 45_000 })
    if (res.exitCode !== 0) {
      if (isComputeOff(res.stderr)) return { vms: [], checkedAt, error: COMPUTE_OFF }
      const line = res.stderr.trim().split('\n').pop() ?? ''
      return { vms: [], checkedAt, error: line || 'gcloud 失败' }
    }
    const raw = JSON.parse(res.stdout || '[]') as Raw[]
    return {
      checkedAt,
      error: null,
      vms: raw.map(r => ({
        name: r.name,
        zone: lastPart(r.zone),
        machine: lastPart(r.machineType),
        status: r.status,
        isSpot: r.scheduling?.provisioningModel === 'SPOT' || r.scheduling?.preemptible === true,
        startedAt: r.lastStartTimestamp ? Date.parse(r.lastStartTimestamp) : null,
        diskGb: (r.disks ?? []).reduce((s, d) => s + Number(d.diskSizeGb ?? 0), 0),
      })),
    }
  } catch (err) {
    return { vms: [], checkedAt, error: String(err).slice(0, 160) }
  }
}

const warned = new Set<string>()

// Colab：官方 Colab CLI 只能在 Linux 上跑，这里装在 WSL 里（/root/envs/colab-cli）。
// `colab usage` 只读，不开运行时、不花计算单元。余额本身有延迟，5 分钟查一次足够。
const COLAB_CLI = '/root/envs/colab-cli/bin/colab'
const COLAB_POLL_MS = 5 * 60_000
// Pro+ 49.99 USD / 600 CU。
const USD_PER_CU = 49.99 / 600

// 多个号：CLI 把登录存在主目录里（~/.local/share/python_keyring），一个主目录只能登一个号。
// WSL 的 $HOME 是号 1；$HOME/colab-acct2、colab-acct3… 各放一个号，
// 登录方法：HOME=$HOME/colab-acct2 colab usage。目录里放一个 .colab-label 文件可改显示名。
// colab-acct1 不算：号 1 就是 $HOME。别的脚本把号 1 错写成 colab-acct1 时，CLI 会建一个没有登录的空目录
// （2026-12-10 遇到过），不跳过的话面板会多出第二个“号 1”并报登录失效。
// 只授权部分权限的号：目录里放 .colab-scopes（如只写 colaboratory），并用同目录的 colab-scoped 启动器登录；
// 原版 colab 刷新登录时会要全部权限而失败，所以这样的号也用 colab-scoped 查。
// 一次 WSL 调用查完所有号。脚本里不用双引号，免得 Windows 转参数时出错（路径没有空格）。
//
// 网络：WSL 默认是 NAT，靠 Windows 转发出网。这个转发会断（2026-12-06 遇到过：代理软件的 TUN 开着，
// WSL 里连百度都连不上），这时 CLI 刷新登录会一直等，不会自己超时。Windows 上 Clash 的混合端口
// （开了“允许局域网连接”时）从 WSL 仍然连得上，所以先花 3 秒试直连 Google，连不上就改走主机的这个端口。
// 只对这次查询生效（HTTPS_PROXY 只设在这个子进程里），不改任何系统或代理设置；查询只有几 KB。
const COLAB_HOST_PROXY_PORT = 7897
// 每个号单独限时、同时查：一个号卡住不会拖住其他号，整次查询不超过约 1 分钟。
const COLAB_ACCOUNT_TIMEOUT_S = 45
const COLAB_SCRIPT =
  "timeout 3 bash -c 'exec 3<>/dev/tcp/oauth2.googleapis.com/443' 2>/dev/null || { " +
  "gw=$(ip route | awk '/^default/ {print $3; exit}'); " +
  `timeout 3 bash -c 'exec 3<>/dev/tcp/$0/${COLAB_HOST_PROXY_PORT}' $gw 2>/dev/null && ` +
  `export HTTPS_PROXY=http://$gw:${COLAB_HOST_PROXY_PORT} && echo @@PROXY; }; ` +
  'd=$(mktemp -d); n=0; ' +
  'for h in $HOME $HOME/colab-acct*/; do [ -d $h ] || continue; h=${h%/}; [ $h = $HOME/colab-acct1 ] && continue; n=$((n+1)); ' +
  '{ echo @@ACCOUNT $h; [ -f $h/.colab-label ] && echo @@LABEL $(head -n1 $h/.colab-label | cut -c1-40); ' +
  `c=${COLAB_CLI}; [ -f $h/.colab-scopes ] && [ -x $c-scoped ] && c=$c-scoped && echo @@SCOPED; ` +
  `HOME=$h timeout -k 5 ${COLAB_ACCOUNT_TIMEOUT_S} $c usage </dev/null 2>&1; s=$?; ` +
  '{ [ $s = 124 ] || [ $s = 137 ]; } && echo @@TIMEOUT; } > $d/$(printf %02d $n) & done; ' +
  'wait; cat $d/* 2>/dev/null; rm -rf $d'

type AccountReading = Omit<ColabAccount, 'label' | 'home' | 'isMain'>

function parseUsage(out: string, loginHint: string): AccountReading {
  const empty = { balance: null, ratePerHour: null, active: null }
  if (/^@@TIMEOUT$/m.test(out)) {
    return { ...empty, error: `查询超时（${COLAB_ACCOUNT_TIMEOUT_S} 秒）：多半是 WSL 连不上 Google，下次会再试` }
  }
  if (/accounts\.google\.com|authorization code|invalid_grant/i.test(out)) {
    return { ...empty, error: `登录已失效：在 WSL 里运行 ${loginHint} 重新登录` }
  }
  const num = (re: RegExp) => {
    const m = re.exec(out)
    return m?.[1] !== undefined ? Number(m[1]) : null
  }
  const balance = num(/balance:\s*([\d.]+)/i)
  if (balance === null) {
    const line = out.trim().split('\n').pop() ?? ''
    return { ...empty, error: line ? line.slice(0, 160) : 'colab usage 没有输出' }
  }
  return {
    balance,
    ratePerHour: num(/rate:\s*([\d.]+)/i),
    active: num(/assignments:\s*(\d+)/i),
    error: null,
  }
}

// 输出按 "@@ACCOUNT <主目录>" 分段；第一段是 $HOME（号 1）。
function parseAccounts(out: string): ColabAccount[] {
  return out
    .split(/^@@ACCOUNT /m)
    .slice(1)
    .map((block, i) => {
      const [home = '', ...rest] = block.split('\n')
      const isMain = i === 0
      let body = rest.join('\n')
      let label = isMain ? '号 1' : `号 ${/colab-acct(\w+)$/.exec(home.trim())?.[1] ?? i + 1}`
      const named = /^@@LABEL (.+)$/m.exec(body)
      if (named?.[1] !== undefined && named[1].trim() !== '') {
        label = named[1].trim()
        body = body.replace(named[0], '')
      }
      const cli = /^@@SCOPED$/m.test(body) ? 'colab-scoped' : 'colab'
      const loginHint = isMain ? `${cli} usage` : `HOME=${home.trim()} ${cli} usage`
      return { label, home: home.trim(), isMain, ...parseUsage(body, loginHint) }
    })
}

async function pollColab($: EngineInterface): Promise<Colab> {
  const checkedAt = await $.clock.now()
  try {
    const res = await $.process.run(['wsl.exe', '-e', 'bash', '-lc', COLAB_SCRIPT], { timeoutMs: 120_000 })
    const accounts = parseAccounts(res.stdout)
    const viaHostProxy = /^@@PROXY$/m.test(res.stdout)
    if (accounts.length === 0) {
      const line = (res.stdout + res.stderr).trim().split('\n').pop() ?? ''
      return { accounts, checkedAt, viaHostProxy, error: line ? line.slice(0, 160) : 'WSL 没有输出' }
    }
    return { accounts, checkedAt, viaHostProxy, error: null }
  } catch (err) {
    return { accounts: [], checkedAt, viaHostProxy: false, error: String(err).slice(0, 160) }
  }
}

// ---- AutoDL（国内 GPU 租用）--------------------------------------------------
// 官方只给“容器实例 Pro”开放 API；普通容器实例（包括子账号）只能用网页登录凭证调网页自己的接口。
// 查询交给本地的一个命令行脚本（凭证在本机加密保存），面板只运行它的 `pane` 命令读一行 JSON：
// {"error":null,"balance":500.0,"consumption":0.0,"instances":[{uuid,name,status,gpu,gpus,startedAt,pricePerHour,…}]}
// 配置文件 %USERPROFILE%\.autodl\pane.json：
//   {"cli": "<脚本路径>", "python": "python", "initialCny": 500, "label": "子账号"}
// 没有这个文件就不显示 AutoDL 一栏。金额单位是人民币元。
type AutodlConfig = { cli: string; python?: string; initialCny?: number; label?: string }

async function autodlConfig($: EngineInterface): Promise<AutodlConfig | null> {
  const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME')) ?? '.'
  const path = `${home}\\.autodl\\pane.json`
  try {
    if (!(await $.fs.exists(path))) return null
    const v = JSON.parse(await $.fs.read(path)) as Partial<AutodlConfig>
    return typeof v.cli === 'string' && v.cli !== '' ? (v as AutodlConfig) : null
  } catch {
    return null
  }
}

async function pollAutodl($: EngineInterface): Promise<Autodl | null> {
  const cfg = await autodlConfig($)
  if (cfg === null) return null
  const checkedAt = await $.clock.now()
  const base: Autodl = {
    label: cfg.label ?? 'AutoDL',
    initial: typeof cfg.initialCny === 'number' ? cfg.initialCny : null,
    balance: null,
    consumption: null,
    instances: [],
    checkedAt,
    error: null,
  }
  try {
    const res = await $.process.run([cfg.python ?? 'python', cfg.cli, 'pane'], { timeoutMs: 60_000 })
    const line = res.stdout.trim().split('\n').pop() ?? ''
    if (!line.startsWith('{')) {
      const err = (res.stderr.trim().split('\n').pop() ?? '') || 'AutoDL 脚本没有输出'
      return { ...base, error: err.slice(0, 160) }
    }
    const v = JSON.parse(line) as { error?: string | null; balance?: number | null; consumption?: number | null; instances?: AutodlInstance[] }
    if (v.error) return { ...base, error: v.error.slice(0, 160) }
    return { ...base, balance: v.balance ?? null, consumption: v.consumption ?? null, instances: v.instances ?? [] }
  } catch (err) {
    return { ...base, error: String(err instanceof Error ? err.message : err).slice(0, 160) }
  }
}

const autodlHours = (i: AutodlInstance, now: number) =>
  i.status === 'running' && i.startedAt ? Math.max(0, (now - Date.parse(i.startedAt)) / 3_600_000) : 0

async function tickAutodl($: EngineInterface): Promise<void> {
  const a = await pollAutodl($)
  await update($, autodlAtom, () => a)
  await refreshStatus($)
  const now = await $.clock.now()
  for (const i of a?.instances ?? []) {
    const hrs = autodlHours(i, now)
    const id = `autodl/${i.uuid}@${i.startedAt}`
    if (hrs >= WARN_HOURS && !warned.has(id)) {
      warned.add(id)
      void $.ui.notify(`AutoDL ${i.name || i.uuid} 已运行 ${hm(hrs)}，记得关机`, { title: 'AutoDL 计费提醒' })
    }
  }
}

// 存储：不开机也一直计费的东西。镜像和快照按存储的（压缩后）大小计，闲置磁盘按容量计。
// 单价（USD / GiB·月，美国区，2026-11 公开价，约数）：
const GIB = 1024 ** 3
const IMAGE_PER_GIB_MONTH = 0.05
const SNAPSHOT_PER_GIB_MONTH = 0.05
const DISK_TYPE_PER_GB_MONTH: Record<string, number> = {
  'pd-standard': 0.04,
  'pd-balanced': 0.1,
  'pd-ssd': 0.17,
  'hyperdisk-balanced': 0.08,
}
const STORAGE_POLL_MS = 10 * 60_000
const when = (iso?: string) => (iso ? Date.parse(iso) : null)

async function gcloudJson<T>($: EngineInterface, args: string, config: string): Promise<T[]> {
  const res = await $.process.run(['cmd.exe', '/d', '/s', '/c', `gcloud ${args} --quiet --configuration=${config}`], { timeoutMs: 60_000 })
  if (res.exitCode !== 0) {
    if (isComputeOff(res.stderr)) throw new Error(COMPUTE_OFF)
    throw new Error(res.stderr.trim().split('\n').pop() || `gcloud ${args.split(' ')[1]} 失败`)
  }
  return JSON.parse(res.stdout || '[]') as T[]
}

async function pollStorage($: EngineInterface, config: string): Promise<Storage> {
  const checkedAt = await $.clock.now()
  try {
    const [images, disks, snapshots, machineImages] = await Promise.all([
      gcloudJson<{ name: string; archiveSizeBytes?: string; storageLocations?: string[]; creationTimestamp?: string }>(
        $,
        'compute images list --no-standard-images --format=json(name,archiveSizeBytes,storageLocations,creationTimestamp)',
        config,
      ),
      gcloudJson<{ name: string; zone: string; sizeGb?: string; type?: string; users?: string[]; creationTimestamp?: string }>(
        $,
        'compute disks list --format=json(name,zone,sizeGb,type,users,creationTimestamp)',
        config,
      ),
      gcloudJson<{ name: string; storageBytes?: string; storageLocations?: string[]; creationTimestamp?: string }>(
        $,
        'compute snapshots list --format=json(name,storageBytes,storageLocations,creationTimestamp)',
        config,
      ),
      gcloudJson<{ name: string; totalStorageBytes?: string; storageLocations?: string[]; creationTimestamp?: string }>(
        $,
        'compute machine-images list --format=json(name,totalStorageBytes,storageLocations,creationTimestamp)',
        config,
      ),
    ])
    const items: StorageItem[] = []
    for (const i of images) {
      const gib = Number(i.archiveSizeBytes ?? 0) / GIB
      items.push({ kind: 'image', name: i.name, gib, location: (i.storageLocations ?? []).join(','), usdPerMonth: gib * IMAGE_PER_GIB_MONTH, createdAt: when(i.creationTimestamp) })
    }
    // 挂在虚拟机上的磁盘已在虚拟机那里算过，这里只算没挂载的。
    for (const d of disks.filter(d => (d.users ?? []).length === 0)) {
      const gib = Number(d.sizeGb ?? 0)
      const type = lastPart(d.type ?? '')
      items.push({ kind: 'disk', name: d.name, gib, location: lastPart(d.zone), usdPerMonth: gib * (DISK_TYPE_PER_GB_MONTH[type] ?? 0.1), createdAt: when(d.creationTimestamp) })
    }
    for (const s of snapshots) {
      const gib = Number(s.storageBytes ?? 0) / GIB
      items.push({ kind: 'snapshot', name: s.name, gib, location: (s.storageLocations ?? []).join(','), usdPerMonth: gib * SNAPSHOT_PER_GIB_MONTH, createdAt: when(s.creationTimestamp) })
    }
    for (const m of machineImages) {
      const gib = Number(m.totalStorageBytes ?? 0) / GIB
      items.push({ kind: 'machine-image', name: m.name, gib, location: (m.storageLocations ?? []).join(','), usdPerMonth: gib * SNAPSHOT_PER_GIB_MONTH, createdAt: when(m.creationTimestamp) })
    }
    return { items, checkedAt, error: null }
  } catch (err) {
    return { items: [], checkedAt, error: String(err instanceof Error ? err.message : err).slice(0, 160) }
  }
}

async function tickStorage($: EngineInterface, config: string): Promise<void> {
  const s = await pollStorage($, config)
  await update($, storageAtom, old => ({ ...old, [config]: s }))
}

// ---- 赠金余额推算 ----------------------------------------------------------
// 控制台里的赠金余额，gcloud 和 API 都读不到。做法：用户用 /gcp-credit <金额> 设一次基准，
// 之后从审计日志还原每台虚拟机的开机区间（开机 / 关机 / 删除 / Spot 抢占），
// 按单价算机器费和启动盘费，再加镜像等存储费，从基准里扣。不含下行流量和税。
// 审计日志默认只保留 30 天，所以基准最好每两三周按控制台校准一次。
//
// 到期日：控制台的每笔赠金有自己的结束日期，到期没用完的作废。/gcp-credit 可以按笔填“金额@结束日期”，
// 面板就按笔显示到期日，并按近 7 天的用量估算到期前用不用得完。Google 先扣最早到期的那笔
// （2026-12-06 控制台核对：Welcome credit 在扣，两笔 Developer Program 月度赠金一直是 100%），
// 所以推算的花费也按到期先后从各笔里扣。
const creditAtom = atom({ plugin: 'gcp-billing', key: 'credit' } as const, {}, { shape: 'credit-3' })
const BASELINE_KEY = 'credit-baseline'
const HOUR = 3_600_000
const DAY = 24 * HOUR
// 日志里不记磁盘大小：G4 按 200 GB hyperdisk，其他按 50 GB pd-balanced 估。
const defaultDiskUsdPerHour = (machine: string) =>
  machine.startsWith('g4-') ? (200 * 0.08) / 730 : (50 * 0.1) / 730

// expires：控制台的结束日期 YYYY-MM-DD，null 表示没填。
type Lot = { usd: number; expires: string | null }
type Baseline = { usd: number; at: number; factor?: number; lots?: Lot[] }
// 文件格式：顶层是号 1（default 配置）的基准，和 0.9 以前的格式相同，旧版本照样读得懂；
// 其他号放在 accounts 里，按配置名。
type BaselineFile = Partial<Baseline> & { accounts?: Record<string, Baseline> }

// 基准存在用户目录下的一个文件里，而不是 $.store：$.store 按插件来源分开存，
// 开发版和正式安装版、不同会话之间会读不到彼此设的基准。
async function baselinePath($: EngineInterface): Promise<string> {
  const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME')) ?? '.'
  return `${home}\\.claude\\gcp-billing-credit.json`
}

const isBaseline = (v: unknown): v is Baseline =>
  typeof v === 'object' && v !== null && typeof (v as Baseline).usd === 'number' && typeof (v as Baseline).at === 'number'

async function readBaselines($: EngineInterface): Promise<Record<string, Baseline>> {
  const out: Record<string, Baseline> = {}
  try {
    const path = await baselinePath($)
    if (await $.fs.exists(path)) {
      const v = JSON.parse(await $.fs.read(path)) as BaselineFile
      if (isBaseline(v)) out[MAIN_CONFIG] = { usd: v.usd, at: v.at, factor: v.factor, lots: v.lots }
      for (const [config, b] of Object.entries(v.accounts ?? {})) {
        if (CONFIG_RE.test(config) && config !== MAIN_CONFIG && isBaseline(b)) out[config] = b
      }
      return out
    }
  } catch {
    // 文件坏了就当没设，走下面的旧存储
  }
  // 兼容 0.4.0 存在 $.store 里的基准，读到就迁到文件里。
  const old: unknown = await $.store.get(BASELINE_KEY)
  if (isBaseline(old)) {
    out[MAIN_CONFIG] = old
    await writeBaselines($, out)
  }
  return out
}

async function writeBaselines($: EngineInterface, all: Record<string, Baseline>): Promise<void> {
  const { [MAIN_CONFIG]: main, ...others } = all
  const file: BaselineFile = { ...(main ?? {}), ...(Object.keys(others).length > 0 ? { accounts: others } : {}) }
  await $.fs.write(await baselinePath($), JSON.stringify(file, null, 2))
}

// 结束日期当天还能用，按当天结束算。
const endOfDay = (ymd: string) => {
  const [y, m, d] = ymd.split('-').map(Number)
  return new Date(y ?? 0, (m ?? 1) - 1, d ?? 1, 23, 59, 59).getTime()
}

// 已花掉的钱按到期先后从各笔里扣（最早到期的先扣，没填日期的最后）。已过期的那笔剩多少都算作废。
function lotsLeft(lots: CreditLot[], spent: number, now: number) {
  const order = [...lots].sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity))
  let rest = spent
  const out = order.map(l => {
    const used = Math.min(l.usd, Math.max(0, rest))
    rest -= used
    return { ...l, left: l.usd - used, expired: l.expiresAt !== null && l.expiresAt <= now }
  })
  // 花得比所有赠金还多：超出部分记在余额上（显示为负数）
  return { lots: out, overspent: Math.max(0, rest) }
}

// 按每天 perDay 的用量往后推：先用最早到期的，到期没用完的作废。
// 返回还能用几天（到全部用完或全部过期为止）和会作废多少钱。
function projectLots(lots: { left: number; expiresAt: number | null }[], perDay: number, now: number) {
  let t = now
  let wasted = 0
  for (const l of lots) {
    if (l.left <= 0) continue
    if (l.expiresAt !== null && l.expiresAt <= t) {
      wasted += l.left
      continue
    }
    const end = t + (l.left / perDay) * DAY
    if (l.expiresAt !== null && end > l.expiresAt) {
      wasted += l.left - ((l.expiresAt - t) / DAY) * perDay
      t = l.expiresAt
    } else {
      t = end
    }
  }
  return { days: Math.floor((t - now) / DAY), wasted }
}

let gcloudPy: [string, string] | null = null

// gcloud.cmd 经过 cmd.exe，带空格和引号的日志过滤条件会被吃掉；
// 改为直接调用 SDK 自带的 python.exe + gcloud.py，参数原样传入。
async function findGcloudPy($: EngineInterface): Promise<[string, string]> {
  if (gcloudPy) return gcloudPy
  const res = await $.process.run(['cmd.exe', '/d', '/s', '/c', 'where gcloud.cmd'], { timeoutMs: 15_000 })
  const cmdPath = res.stdout.split(/\r?\n/).find(l => l.trim().toLowerCase().endsWith('gcloud.cmd'))?.trim()
  if (!cmdPath) throw new Error('找不到 gcloud.cmd')
  const root = cmdPath.replace(/[\\/]bin[\\/]gcloud\.cmd$/i, '')
  gcloudPy = [`${root}\\platform\\bundledpython\\python.exe`, `${root}\\lib\\gcloud.py`]
  return gcloudPy
}

type AuditEntry = {
  timestamp: string
  operation?: { first?: boolean; last?: boolean }
  resource?: { labels?: { zone?: string } }
  protoPayload: {
    methodName: string
    resourceName: string
    status?: { code?: number }
    request?: { machineType?: string; scheduling?: { provisioningModel?: string; preemptible?: boolean } }
  }
}

async function readAudit($: EngineInterface, days: number, config: string): Promise<AuditEntry[]> {
  const [py, script] = await findGcloudPy($)
  const res = await $.process.run(
    [
      py,
      script,
      'logging',
      'read',
      'resource.type="gce_instance" AND protoPayload.methodName:"compute.instances."',
      `--freshness=${days}d`,
      '--limit=5000',
      '--quiet',
      `--configuration=${config}`,
      '--format=json(timestamp,protoPayload.methodName,protoPayload.resourceName,resource.labels.zone,operation.first,operation.last,protoPayload.status.code,protoPayload.request.machineType,protoPayload.request.scheduling)',
    ],
    { timeoutMs: 120_000 },
  )
  if (res.exitCode !== 0) {
    throw new Error(res.stderr.trim().split('\n').pop() || 'gcloud logging read 失败')
  }
  return JSON.parse(res.stdout || '[]') as AuditEntry[]
}

// spot：按 Spot 价还是按需价算。日志和当前状态都看不出来时按 Spot（0.11.3 以前全按 Spot）。
type VmLife = { machine: string; zone: string; spot: boolean; ups: [number, number][]; lives: [number, number][] }

// 把审计日志还原成每台虚拟机的“运行区间”和“存在区间”。
function reconstruct(entries: AuditEntry[], snap: Snapshot | null, now: number): Map<string, VmLife> {
  const vms = new Map<string, VmLife>()
  const get = (name: string) => {
    let v = vms.get(name)
    if (!v) {
      v = { machine: '', zone: '', spot: true, ups: [], lives: [] }
      vms.set(name, v)
    }
    return v
  }
  const open = new Map<string, { up: number | null; born: number | null }>()
  const sorted = [...entries].sort((a, b) => a.timestamp.localeCompare(b.timestamp))
  for (const e of sorted) {
    const p = e.protoPayload
    const method = p.methodName.split('.').pop() ?? ''
    const name = lastPart(p.resourceName)
    const op = e.operation ?? {}
    const t = Date.parse(e.timestamp)
    const v = get(name)
    if (method === 'insert' && op.first && p.request?.machineType) {
      v.machine = lastPart(p.request.machineType)
      v.zone = e.resource?.labels?.zone ?? ''
      const sch = p.request.scheduling
      if (sch !== undefined) v.spot = sch.provisioningModel === 'SPOT' || sch.preemptible === true
    }
    if ((p.status?.code ?? 0) !== 0) continue // 缺货等失败操作不计费
    const o = open.get(name) ?? { up: null, born: null }
    open.set(name, o)
    if ((method === 'insert' || method === 'start' || method === 'resume') && op.last) {
      if (o.up === null) o.up = t
      if (method === 'insert') o.born = t
    } else if (
      ((method === 'stop' || method === 'deferredStop' || method === 'suspend') && op.last) ||
      ((method === 'preempted' || method === 'guestTerminate' || method === 'delete') && op.first)
    ) {
      if (o.up !== null) v.ups.push([o.up, t])
      o.up = null
      if (method === 'delete') {
        v.lives.push([o.born ?? 0, t])
        o.born = null
      }
    }
  }
  // 还开着的：以 gcloud 当前状态为准，补上没有关机记录的区间。
  for (const vm of snap?.vms ?? []) {
    const v = get(vm.name)
    if (!v.machine) {
      v.machine = vm.machine
      v.zone = vm.zone
    }
    v.spot = vm.isSpot
    const o = open.get(vm.name) ?? { up: null, born: null }
    if (vm.status === 'RUNNING') v.ups.push([o.up ?? vm.startedAt ?? now, now])
    v.lives.push([o.born ?? 0, now])
  }
  return vms
}

const overlapHours = ([a, b]: [number, number], from: number, to: number) =>
  Math.max(0, Math.min(b, to) - Math.max(a, from)) / HOUR

function spendBetween(vms: Map<string, VmLife>, storage: Storage | null, from: number, to: number) {
  let vmUsd = 0
  let diskUsd = 0
  let vmHours = 0
  for (const v of vms.values()) {
    const r = PRICES[`${v.machine}|${regionOf(v.zone)}|${v.spot ? 'spot' : 'std'}`] ?? 0
    for (const u of v.ups) {
      const hrs = overlapHours(u, from, to)
      vmHours += hrs
      vmUsd += hrs * r
    }
    for (const l of v.lives) diskUsd += overlapHours(l, from, to) * defaultDiskUsdPerHour(v.machine)
  }
  let storageUsd = 0
  for (const i of storage?.items ?? []) {
    storageUsd += overlapHours([i.createdAt ?? 0, to], from, to) * (i.usdPerMonth / 730)
  }
  return { vmUsd, diskUsd, storageUsd, vmHours }
}

// 从 from 到现在、以及近 7 天的推算花费（未乘校准系数）。
async function estimateSince($: EngineInterface, from: number, config: string) {
  const now = await $.clock.now()
  const from7 = now - 7 * DAY
  const days = Math.min(30, Math.ceil((now - Math.min(from, from7)) / DAY) + 1)
  const [entries, snaps, storages] = await Promise.all([readAudit($, days, config), read($, snapshot), read($, storageAtom)])
  const vms = reconstruct(entries, snaps[config] ?? null, now)
  const storage = storages[config] ?? null
  return { now, since: spendBetween(vms, storage, from, now), week: spendBetween(vms, storage, from7, now) }
}

const totalOf = (s: { vmUsd: number; diskUsd: number; storageUsd: number }) => s.vmUsd + s.diskUsd + s.storageUsd

// 日志算不到流量、hyperdisk 的 IOPS/吞吐费和 Spot 当天的浮动价。每次按控制台重设基准时，
// 用“控制台实际花掉 ÷ 推算花掉”得到校准系数，之后的推算乘上它，把这些按比例补进来。
// 推算太少（不到 $0.5）时样本不够，沿用旧系数；系数限制在 0.7–1.6，防止一次填错带偏。
const FACTOR_MIN = 0.7
const FACTOR_MAX = 1.6

// 上次基准到这次之间实际花掉多少：按结束日期把两次的各笔对上，相减。
// 这次多出来的那几笔是新发的赠金（例如每月的 Developer Program 赠金），不算花费；
// 上次有、这次没了的，没过期就是用完了，算花费，过期了不算。对不上（一边没写日期）时返回 null。
function actualSpent(old: Baseline, lots: Lot[], now: number): number | null {
  const oldLots = old.lots ?? []
  const undated = (ls: Lot[]) => ls.length === 0 || ls.every(l => l.expires === null)
  if (undated(oldLots) && undated(lots)) return old.usd - lots.reduce((n, l) => n + l.usd, 0)
  if (oldLots.length === 0 || oldLots.some(l => l.expires === null) || lots.some(l => l.expires === null)) return null
  const unmatched = [...lots]
  let spent = 0
  for (const o of oldLots) {
    const i = unmatched.findIndex(l => l.expires === o.expires)
    if (i >= 0) {
      spent += o.usd - (unmatched[i]?.usd ?? 0)
      unmatched.splice(i, 1)
    } else if (o.expires !== null && endOfDay(o.expires) > now) {
      spent += o.usd
    }
  }
  return spent
}

async function tickCredit($: EngineInterface, config: string): Promise<void> {
  const base = (await readBaselines($))[config]
  if (base === undefined) {
    await update($, creditAtom, old => {
      const { [config]: _gone, ...rest } = old
      return rest
    })
    return
  }
  const factor = base.factor ?? 1
  try {
    const { now, since: s, week: w } = await estimateSince($, base.at, config)
    const credit: Credit = {
      baselineUsd: base.usd,
      baselineAt: base.at,
      lots: (base.lots ?? []).map(l => ({ usd: l.usd, expiresAt: l.expires === null ? null : endOfDay(l.expires) })),
      vmUsd: s.vmUsd * factor,
      diskUsd: s.diskUsd * factor,
      storageUsd: s.storageUsd * factor,
      vmHours: s.vmHours,
      factor,
      last7dUsd: totalOf(w) * factor,
      checkedAt: now,
      error: now - base.at > 30 * DAY ? '基准已超过 30 天，日志不全，请按控制台重设一次' : null,
    }
    await update($, creditAtom, old => ({ ...old, [config]: credit }))
  } catch (err) {
    const msg = String(err instanceof Error ? err.message : err).slice(0, 160)
    await update($, creditAtom, old => {
      const prev = old[config]
      return prev ? { ...old, [config]: { ...prev, error: msg } } : old
    })
  }
}

const KIND_LABEL: Record<StorageItem['kind'], string> = {
  image: '镜像',
  disk: '闲置磁盘',
  snapshot: '快照',
  'machine-image': '机器映像',
}

async function tickColab($: EngineInterface): Promise<void> {
  const c = await pollColab($)
  await update($, colabAtom, () => c)
  await refreshStatus($)
}

async function refreshStatus($: EngineInterface): Promise<void> {
  const parts: string[] = []
  const [accounts, snaps] = await Promise.all([read($, accountsAtom), read($, snapshot)])
  let count = 0
  let total = 0
  for (const a of accounts) {
    const snap = snaps[a.config]
    for (const v of snap?.vms ?? []) {
      if (v.status !== 'RUNNING' || snap === undefined) continue
      count += 1
      total += (rate(v) ?? 0) * hours(v, snap.checkedAt)
    }
  }
  if (count > 0) parts.push(`GCP ${count} 台运行中 ≈${usd(total)}`)
  const ad = await read($, autodlAtom)
  const adRunning = (ad?.instances ?? []).filter(i => i.status === 'running')
  if (adRunning.length > 0) parts.push(`AutoDL ${adRunning.length} 台运行中`)
  const c = await read($, colabAtom)
  const billing = (c?.accounts ?? []).filter(a => (a.active ?? 0) > 0)
  if (billing.length > 0) {
    const n = billing.reduce((s, a) => s + (a.active ?? 0), 0)
    const r = billing.reduce((s, a) => s + (a.ratePerHour ?? 0), 0)
    parts.push(`Colab ${n} 个运行时 ${+r.toFixed(2)} CU/时`)
  }
  $.ui.status(parts.length > 0 ? parts.join(' · ') : undefined)
}

// 每分钟：所有号的虚拟机。
async function tick($: EngineInterface): Promise<void> {
  const known = await read($, accountsAtom)
  const accounts = known.length > 0 ? known : await tickAccounts($)
  const results = await Promise.all(accounts.map(async a => ({ a, snap: await poll($, a.config) })))
  await update($, snapshot, old => {
    const next = { ...old }
    for (const { a, snap } of results) next[a.config] = snap
    return next
  })
  await update($, nowAtom, () => Math.max(...results.map(r => r.snap.checkedAt)))
  await refreshStatus($)
  // AutoDL 有机器在跑时每分钟查一次，平时跟 Colab 一样 5 分钟一次。
  if (((await read($, autodlAtom))?.instances ?? []).some(i => i.status === 'running')) void tickAutodl($)
  for (const { a, snap } of results) {
    const who = accounts.length > 1 ? `${a.label} ` : ''
    for (const v of snap.vms.filter(v => v.status === 'RUNNING')) {
      const hrs = hours(v, snap.checkedAt)
      const id = `${a.config}/${v.name}@${v.startedAt}`
      if (hrs >= WARN_HOURS && !warned.has(id)) {
        warned.add(id)
        void $.ui.notify(`${who}${v.name} 已运行 ${hm(hrs)}，记得检查或删除`, { title: 'GCP 计费提醒' })
        $.ui.toast(`GCP：${who}${v.name} 已运行超过 ${WARN_HOURS} 小时`, { timeoutMs: 10_000 })
      }
    }
  }
}

// 每 10 分钟：重新找号，再按号查存储、推算赠金（推算要用到存储列表，所以先查存储）。
async function slowTick($: EngineInterface, accounts?: GcpAccount[]): Promise<void> {
  const list = accounts ?? (await tickAccounts($))
  await Promise.all(list.map(a => tickStorage($, a.config).then(() => tickCredit($, a.config))))
}

async function refreshAll($: EngineInterface): Promise<void> {
  const accounts = await tickAccounts($)
  await tick($)
  await slowTick($, accounts)
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'gcp', description: '打开 GCP / Colab 计费面板并立即刷新' })
    await $.command.register({
      name: 'gcp-credit',
      description: '设定 GCP 赠金基准：每笔“剩余金额@结束日期”，如 /gcp-credit 125.50@2027-01-15 10@2027-11-04；其他号前面加 号2',
    })
    void tickColab($)
    void tickAutodl($)
    // 余额推算要用到虚拟机状态和存储列表，按顺序跑。
    void refreshAll($)
    $.clock.every(POLL_MS, () => void tick($))
    $.clock.every(COLAB_POLL_MS, () => void tickColab($))
    $.clock.every(COLAB_POLL_MS, () => void tickAutodl($))
    $.clock.every(STORAGE_POLL_MS, () => void slowTick($))
    // 每 15 秒只走本地时钟，让时长和金额跳动，不额外调用 gcloud。
    $.clock.every(15_000, () => {
      void $.clock.now().then(t => update($, nowAtom, () => t))
    })
    void $.ui.open({ id: PANE, title: 'GCP · Colab 计费' })
    return next(e)
  })

  on('command.run', { command: 'gcp' }, async $ => {
    await $.ui.open({ id: PANE, title: 'GCP · Colab 计费' })
    await Promise.all([refreshAll($), tickColab($), tickAutodl($)])
    return { text: 'GCP / Colab / AutoDL 计费面板已刷新。' }
  })

  on('command.run', { command: 'gcp-credit' }, async ($, e) => {
    let accounts = await read($, accountsAtom)
    if (accounts.length === 0) accounts = await tickAccounts($)
    // 号：第一个词是“号2”“号 2”或配置名（gcp2）；不写就是号 1。
    let args = e.args.trim().replace(/^号\s*(\d+)/, (_, n: string) => (n === '1' ? MAIN_CONFIG : `gcp${n}`))
    let config = MAIN_CONFIG
    const first = /^([a-z][a-z0-9-]*)(\s+|$)/.exec(args)
    if (first?.[1] !== undefined) {
      config = first[1]
      args = args.slice(first[0].length)
    }
    const account = accounts.find(a => a.config === config)
    const names = accounts.map(a => `${a.label}（${a.config}）`).join('、')
    if (account === undefined) return { text: `没有这个号：${config}。现有：${names}` }

    const usage =
      '用法：/gcp-credit 125.50@2027-01-15 10@2027-11-04（控制台 Billing > Credits 里每笔可用赠金的“剩余金额@结束日期”，' +
      '空格隔开；只填一个总额也行，但就看不到到期日）。其他号在前面加号码，如 /gcp-credit 号2 300@2027-03-01'
    const tokens = args.split(/\s+/).filter(Boolean)
    if (tokens.length === 0) {
      const all = await readBaselines($)
      const lines = accounts.map(a => {
        const b = all[a.config]
        if (b === undefined) return `${a.label}：还没设`
        const lots = (b.lots ?? []).map(l => `$${l.usd.toFixed(2)}${l.expires ? `@${l.expires}` : ''}`).join(' ')
        return `${a.label}：$${b.usd.toFixed(2)}（${new Date(b.at).toLocaleString()} 设定）${lots ? `，各笔 ${lots}` : ''}`
      })
      return { text: `${lines.join('\n')}\n${usage}` }
    }
    const lots: Lot[] = []
    for (const t of tokens) {
      const m = /^\$?(\d+(?:\.\d+)?)(?:@(\d{4})-(\d{1,2})-(\d{1,2}))?$/.exec(t)
      if (!m?.[1]) return { text: `看不懂“${t}”。${usage}` }
      let expires: string | null = null
      if (m[2] !== undefined) {
        const [y, mo, d] = [Number(m[2]), Number(m[3]), Number(m[4])]
        const dt = new Date(y, mo - 1, d)
        if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return { text: `日期不对：${t}` }
        expires = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`
      }
      lots.push({ usd: Number(m[1]), expires })
    }
    const total = lots.reduce((n, l) => n + l.usd, 0)
    const now = await $.clock.now()
    const all = await readBaselines($)
    const old = all[config]
    let factor = old?.factor ?? 1
    let note = ''
    if (old !== undefined) {
      const actual = actualSpent(old, lots, now)
      if (actual === null) {
        note = `这次按笔记录，和上次的基准对不上，没有重新校准，沿用系数 ×${factor.toFixed(3)}。`
      } else {
        try {
          const est = totalOf((await estimateSince($, old.at, config)).since)
          if (est >= 0.5 && actual > 0) {
            factor = Math.min(FACTOR_MAX, Math.max(FACTOR_MIN, actual / est))
            note = `上次基准以来推算 $${est.toFixed(2)}、实际 $${actual.toFixed(2)}，校准系数 ×${factor.toFixed(3)}。`
          } else {
            note = `上次基准以来花费太少（推算 $${est.toFixed(2)}），沿用校准系数 ×${factor.toFixed(3)}。`
          }
        } catch (err) {
          note = `没能读日志校准（${String(err instanceof Error ? err.message : err).slice(0, 80)}），沿用系数 ×${factor.toFixed(3)}。`
        }
      }
    }
    all[config] = { usd: total, at: now, factor, lots }
    await writeBaselines($, all)
    await $.ui.open({ id: PANE, title: 'GCP · Colab 计费' })
    await tickCredit($, config)
    const dated = lots.filter(l => l.expires !== null).map(l => l.expires as string).sort()
    const soonest = dated[0] !== undefined ? `，最早 ${dated[0]} 到期` : ''
    return { text: `已设定${account.label}的赠金基准 $${total.toFixed(2)}（${lots.length} 笔${soonest}）。${note}` }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const [accounts, snaps, storages, credits] = await Promise.all([
      read($, accountsAtom),
      read($, snapshot),
      read($, storageAtom),
      read($, creditAtom),
    ])
    const shown = accounts.filter(a => snaps[a.config] !== undefined)
    if (shown.length === 0) {
      return <Text dimColor>正在查询 gcloud…</Text>
    }

    const lastGcp = Math.max(...shown.map(a => snaps[a.config]?.checkedAt ?? 0))
    const now = Math.max(await read($, nowAtom), lastGcp)
    const ago = Math.round((now - lastGcp) / 1000)
    const isGcpMulti = shown.length > 1
    const colab = await read($, colabAtom)
    const colabAccounts = colab?.accounts ?? []
    const isMulti = colabAccounts.length > 1
    const colabTotal = colabAccounts.reduce((s, a) => s + (a.balance ?? 0), 0)
    const anyBilling = colabAccounts.some(a => (a.active ?? 0) > 0)
    const colabAgo = colab === null ? 0 : Math.round((now - colab.checkedAt) / 60_000)
    const autodl = await read($, autodlAtom)
    const adList = autodl?.instances ?? []
    const adRunning = adList.filter(i => i.status === 'running')
    const adStopped = adList.length - adRunning.length
    const adRate = adRunning.reduce((s, i) => s + (i.pricePerHour ?? 0), 0)
    const cny = (n: number) => `¥${n.toFixed(2)}`
    const md = (t: number) => {
      const d = new Date(t)
      return `${d.getMonth() + 1}-${d.getDate()}`
    }
    const ymd = (t: number) => `${new Date(t).getFullYear()}-${md(t)}`

    // 每个号要显示的数字。
    const views = shown.map(a => {
      const snap = snaps[a.config] as Snapshot
      const running = snap.vms.filter(v => v.status === 'RUNNING')
      const others = snap.vms.filter(v => v.status !== 'RUNNING')
      let perHour = 0
      let spent = 0
      let unknown = false
      for (const v of running) {
        const r = rate(v)
        if (r === null) unknown = true
        const all = (r ?? 0) + v.diskGb * DISK_PER_GB_HOUR
        perHour += all
        spent += all * hours(v, now)
      }
      const idleDisk = others.reduce((s, v) => s + v.diskGb, 0)
      const storage = storages[a.config] ?? null
      const storageMonthly = (storage?.items ?? []).reduce((s, i) => s + i.usdPerMonth, 0)
      const storageGib = (storage?.items ?? []).reduce((s, i) => s + i.gib, 0)
      const credit = credits[a.config] ?? null
      // 推算结果每 10 分钟更新；其间把正在跑的机器按秒加上去，数字随时间走。
      const liveExtra = credit === null ? 0 : (perHour * Math.max(0, now - credit.checkedAt) / HOUR) * credit.factor
      const creditSpent = credit === null ? 0 : credit.vmUsd + credit.diskUsd + credit.storageUsd + liveExtra
      let creditLeft = credit === null ? 0 : credit.baselineUsd - creditSpent
      const perDay7 = credit === null ? 0 : credit.last7dUsd / 7
      let daysLeft = perDay7 > 0 ? Math.floor(creditLeft / perDay7) : null
      // 按笔填了结束日期时：按到期先后扣，过期的作废，再按近 7 天用量估算会不会有钱到期作废。
      let lots: (CreditLot & { left: number; expired: boolean })[] = []
      let wasted = 0
      if (credit !== null && credit.lots.length > 0) {
        const r = lotsLeft(credit.lots, creditSpent, now)
        lots = r.lots.filter(l => !l.expired)
        creditLeft = lots.reduce((s, l) => s + l.left, 0) - r.overspent
        daysLeft = null
        if (perDay7 > 0) {
          const p = projectLots(lots, perDay7, now)
          daysLeft = p.days
          wasted = p.wasted
        }
      }
      const dated = lots.filter(l => l.expiresAt !== null && l.left >= 0.005)
      return { a, snap, running, others, perHour, spent, unknown, idleDisk, storage, storageMonthly, storageGib,
        credit, creditSpent, creditLeft, perDay7, daysLeft, dated, wasted }
    })

    // 自适应排版：先估算单栏（GCP 在上、Colab 在下）要占多少行，面板放得下就用单栏，
    // 放不下才切成左右两栏，免得滚动。估算按面板的列数折行。
    // 桌面端实测（2026-11-17）：一行约 24 px、一列约 14 px，常见停靠宽度 33 列、高 54 行；
    // 小字比一行矮，估算偏多，只会在确实放不下时才切两栏。
    const cols = Math.max(20, e.props.bodyColumns)
    const roomRows = e.props.scroll.bodyRows
    const lines = (...texts: string[]) => texts.reduce((n, t) => n + Math.max(1, Math.ceil(t.length * 1.6 / cols)), 0)
    const singleRows =
      views.reduce(
        (n, v) =>
          n +
          // 余额推算：标题 + 大数字(2 行高) + 2 行小字，到期一行，会作废时再一行
          5 + (v.dated.length > 0 ? lines('到期 $000.00 2027-1-15（00 天）'.repeat(v.dated.length)) : 0) + (v.wasted >= 0.5 ? 1 : 0) +
          // 虚拟机：标题 + 一行 + 每台 2 行 + 已停止一行
          2 + v.running.length * 3 + (v.others.length > 0 ? 2 : 0) +
          // 存储：标题 + 合计 + 每项一行（长名字会折行）
          2 + (v.storage?.items ?? []).reduce((k, i) => k + lines(`${KIND_LABEL[i.kind]} ${i.name} · 00 GiB · $0.00`), 0) +
          // 区块之间的空隙
          4,
        0,
      ) +
      // Colab：标题 + 每个号（多号时加名字一行）大数字 + 约值 + 状态（计费时多一行），计费时末尾提示一行
      2 +
      colabAccounts.reduce((n, a) => n + 3 + (isMulti ? 1 : 0) + ((a.active ?? 0) > 0 ? 1 : 0), 0) +
      (colabAccounts.length === 0 ? 1 : 0) + (anyBilling ? 1 : 0) + (colab?.viaHostProxy === true ? 1 : 0) +
      // AutoDL：标题 + 余额(2 行高) + 额度一行 + 每台运行中一行 + 用完估算一行 + 空隙
      (autodl === null ? 0 : 7 + adRunning.length + (adRunning.length > 0 ? 1 : 0)) +
      // 刷新行 + 空隙
      2 + 4
    const isSplit = roomRows > 0 && roomRows < singleRows

    const section = (title: string) => (
      <Text size="caption" weight="medium" dimColor>
        {title}
      </Text>
    )

    const gcpBlock = (v: (typeof views)[number]) => {
      const { a, snap, running, others, credit } = v
      const who = isGcpMulti ? `${a.label} · ` : ''
      const setHint = a.config === MAIN_CONFIG ? '/gcp-credit' : `/gcp-credit 号${/\d+$/.exec(a.label)?.[0] ?? a.config}`
      return [
        /* 赠金余额 */
        <Box flexDirection="column" key={`${a.config}:credit`}>
          {section(`${who}GCP 赠金余额 · 推算`)}
          {credit === null ? (
            <Text size="footnote" dimColor>
              输入 {setHint} 加控制台每笔赠金的“剩余金额@结束日期”，设一次基准
            </Text>
          ) : (
            <Box flexDirection="column">
              <Text size="title" weight="semibold" tabular color={v.creditLeft < 20 ? 'warning' : undefined}>
                ≈ {usd(v.creditLeft)}
              </Text>
              <Text size="footnote" dimColor tabular>
                基准 {usd(credit.baselineUsd)}（{md(credit.baselineAt)}）· 已用 {usd(v.creditSpent)}
              </Text>
              <Text size="footnote" dimColor tabular>
                日均 {usd(v.perDay7)}（近 7 天）
                {v.daysLeft !== null && v.wasted < 0.5 ? ` · 约 ${v.daysLeft} 天用完` : ''}
                {credit.factor !== 1 ? ` · 校准 ×${credit.factor.toFixed(2)}` : ''}
              </Text>
              {v.dated.length > 0 && (
                <Text size="footnote" dimColor tabular>
                  到期{' '}
                  {v.dated
                    .map(l => `${usd(l.left)} ${ymd(l.expiresAt ?? 0)}（${Math.max(0, Math.ceil(((l.expiresAt ?? 0) - now) / DAY))} 天）`)
                    .join(' · ')}
                </Text>
              )}
              {v.wasted >= 0.5 && (
                <Text size="footnote" color="warning" tabular>
                  按近 7 天的用量，约 {usd(v.wasted)} 到期前用不完会作废
                </Text>
              )}
              {credit.error !== null && (
                <Text size="footnote" color="warning">
                  {credit.error}
                </Text>
              )}
            </Box>
          )}
        </Box>,

        /* 虚拟机 */
        <Box flexDirection="column" key={`${a.config}:vms`}>
          {section(running.length === 0 ? `${who}虚拟机` : `${who}虚拟机 · 运行中 ${running.length} 台`)}
          {snap.error === COMPUTE_OFF ? (
            <Text size="footnote" dimColor>
              {COMPUTE_OFF}
            </Text>
          ) : snap.error !== null ? (
            <Text size="footnote" color="error">
              查询失败：{snap.error}
            </Text>
          ) : null}
          {snap.error === COMPUTE_OFF ? null : running.length === 0 ? (
            <Text size="footnote" dimColor>
              空闲，不产生机器费用
            </Text>
          ) : (
            <Text size="heading" weight="semibold" tabular>
              {usd(v.spent)}
              <Text size="footnote" weight="regular" dimColor>
                {'  '}每小时 {usd(v.perHour)}
                {v.unknown ? '+' : ''}
              </Text>
            </Text>
          )}
          {running.map(vm => {
            const r = rate(vm)
            const hrs = hours(vm, now)
            const isLong = hrs >= WARN_HOURS
            return (
              <Box flexDirection="column" key={vm.name}>
                <Text size="footnote" weight="semibold" color={isLong ? 'warning' : undefined}>
                  {vm.name}
                  {isLong ? ' · 超过 1 小时' : ''}
                </Text>
                <Text size="footnote" dimColor tabular>
                  {vm.machine} · {vm.zone} · {vm.isSpot ? 'Spot' : '按需'} · {hm(hrs)} ·{' '}
                  {r === null ? '单价未知' : `${usd(r * hrs)}`}
                </Text>
              </Box>
            )
          })}
          {others.length > 0 && (
            <Text size="footnote" dimColor>
              已停止 {others.length} 台（{others.map(o => o.name).join('、')}）· 磁盘约{' '}
              {usd(v.idleDisk * DISK_PER_GB_MONTH)}/月
            </Text>
          )}
        </Box>,

        /* 存储 */
        <Box flexDirection="column" key={`${a.config}:storage`}>
          {section(`${who}存储 · 不开机也计费`)}
          {v.storage === null ? (
            <Text size="footnote" dimColor>
              正在查询…
            </Text>
          ) : v.storage.error === COMPUTE_OFF ? (
            <Text size="footnote" dimColor>
              没开 Compute Engine，没有镜像和磁盘
            </Text>
          ) : v.storage.error !== null ? (
            <Text size="footnote" color="error">
              {v.storage.error}
            </Text>
          ) : v.storage.items.length === 0 ? (
            <Text size="footnote" dimColor>
              没有镜像、闲置磁盘或快照
            </Text>
          ) : (
            <Box flexDirection="column">
              <Text size="footnote" tabular>
                {usd(v.storageMonthly)}/月 · {v.storageGib.toFixed(0)} GiB · {usd(v.storageMonthly / 30)}/天
              </Text>
              {v.storage.items.map(i => (
                <Text size="caption" dimColor tabular key={`${i.kind}:${i.name}`}>
                  {KIND_LABEL[i.kind]} {i.name} · {i.gib.toFixed(0)} GiB · {usd(i.usdPerMonth)}
                </Text>
              ))}
            </Box>
          )}
        </Box>,
      ]
    }

    const gcpColumn = (
      <Box flexDirection="column" gap={2} width={isSplit ? '58%' : '100%'} flexShrink={1}>
        {views.flatMap(gcpBlock)}
      </Box>
    )

    const accountBlock = (a: ColabAccount) => {
      const r = a.ratePerHour ?? 0
      const isBilling = (a.active ?? 0) > 0
      return (
        <Box flexDirection="column" key={a.home}>
          {isMulti && (
            <Text size="footnote" weight="semibold">
              {a.label}
            </Text>
          )}
          {a.error !== null ? (
            <Text size="footnote" color="error">
              {a.error}
            </Text>
          ) : (
            <Box flexDirection="column">
              <Text size={isMulti ? 'heading' : 'title'} weight="semibold" tabular>
                {(a.balance ?? 0).toFixed(1)} CU
              </Text>
              <Text size="footnote" dimColor tabular>
                约值 {usd((a.balance ?? 0) * USD_PER_CU)}（Pro+ 单价）
              </Text>
              {isBilling ? (
                <Text size="footnote" color="warning" tabular>
                  {a.active} 个运行时在计费 · {r} CU/时 · 约 {usd(r * USD_PER_CU)}/时
                  {r > 0 ? ` · 约 ${Math.floor((a.balance ?? 0) / r)} 小时用完` : ''}
                </Text>
              ) : (
                <Text size="footnote" dimColor>
                  没有运行时在计费
                </Text>
              )}
            </Box>
          )}
        </Box>
      )
    }

    const colabColumn = (
      <Box flexDirection="column" gap={2} width={isSplit ? '42%' : '100%'} flexShrink={1}>
        <Box flexDirection="column" gap={1}>
          {section(isMulti ? `Colab Pro+ · ${colabAccounts.length} 个号 · 合计 ${colabTotal.toFixed(1)} CU` : 'Colab Pro+')}
          {colab === null ? (
            <Text size="footnote" dimColor>
              正在查询 colab usage…
            </Text>
          ) : colab.error !== null ? (
            <Text size="footnote" color="error">
              {colab.error}
            </Text>
          ) : (
            colabAccounts.map(accountBlock)
          )}
          {colab?.viaHostProxy === true && (
            <Text size="footnote" color="warning">
              WSL 直连外网不通，这次改走 Windows 上的代理端口查询；WSL 里跑 Colab 任务前要先修好网络
            </Text>
          )}
          {anyBilling && (
            <Text size="footnote" dimColor>
              用完 colab stop，再 colab sessions 确认{isMulti ? '（号 2 起命令前加 HOME=…）' : ''}
            </Text>
          )}
        </Box>

        {/* AutoDL */}
        {autodl !== null && (
          <Box flexDirection="column">
            {section(`AutoDL · ${autodl.label}`)}
            {autodl.error !== null ? (
              <Text size="footnote" color="error">
                {autodl.error}
              </Text>
            ) : (
              <Box flexDirection="column">
                <Text size="heading" weight="semibold" tabular color={(autodl.balance ?? 0) < 50 ? 'warning' : undefined}>
                  {cny(autodl.balance ?? 0)}
                </Text>
                <Text size="footnote" dimColor tabular>
                  {autodl.initial !== null && autodl.balance !== null
                    ? `额度 ${cny(autodl.initial)} · 已用 ${cny(Math.max(0, autodl.initial - autodl.balance))}`
                    : `累计消费 ${cny(autodl.consumption ?? 0)}`}
                </Text>
                {adRunning.map(i => {
                  const hrs = autodlHours(i, now)
                  return (
                    <Text size="footnote" color="warning" tabular key={i.uuid}>
                      {i.gpu || i.uuid} ×{i.gpus ?? 1} · {hm(hrs)} ·{' '}
                      {i.pricePerHour !== null ? `${cny(i.pricePerHour)}/时 · 本次约 ${cny(i.pricePerHour * hrs)}` : '单价未知'}
                    </Text>
                  )
                })}
                {adRunning.length > 0 ? (
                  adRate > 0 && autodl.balance !== null ? (
                    <Text size="footnote" dimColor tabular>
                      共 {cny(adRate)}/时 · 余额约 {Math.floor(autodl.balance / adRate)} 小时用完
                    </Text>
                  ) : null
                ) : (
                  <Text size="footnote" dimColor>
                    没有实例在运行{adStopped > 0 ? ` · 已关机 ${adStopped} 台（连续关机 15 天会被释放）` : ''}
                  </Text>
                )}
              </Box>
            )}
          </Box>
        )}
      </Box>
    )

    return (
      <Box flexDirection="column" gap={2}>
        <Box
          flexDirection={isSplit ? 'row' : 'column'}
          columnGap={3}
          rowGap={2}
          alignItems="flex-start"
        >
          {gcpColumn}
          {colabColumn}
        </Box>

        <Box flexDirection="row" columnGap={2} alignItems="center">
          <Button
            key="refresh"
            label="立即刷新"
            onPress={async () => {
              await Promise.all([refreshAll($), tickColab($), tickAutodl($)])
            }}
          />
          <Text size="caption" dimColor>
            GCP {ago <= 1 ? '刚刚' : `${ago} 秒前`} · Colab {colabAgo < 1 ? '刚刚' : `${colabAgo} 分钟前`} ·
            {autodl !== null ? ` AutoDL ${Math.round((now - autodl.checkedAt) / 60_000) < 1 ? '刚刚' : `${Math.round((now - autodl.checkedAt) / 60_000)} 分钟前`} ·` : ''}
            不含流量，以账单为准
          </Text>
        </Box>
      </Box>
    )
  })
}
