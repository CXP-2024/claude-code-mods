import { expect, test } from 'claude-code/testing'

const PANE = {
  plugin: 'gcp-billing',
  component: 'Pane',
  requestId: 'gcp-billing',
  props: {
    title: 'GCP · Colab 计费',
    isFocused: false,
    bodyColumns: 90,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 30 },
    view: {},
  },
} as const

const NOW = Date.UTC(2026, 10, 17, 12, 0, 0)

// What the pane reads, as the session's state holds it (shape tag + value).
const SEED: Record<string, unknown> = {
  accounts: { shape: 'accounts-1', value: [{ config: 'default', label: '号 1' }] },
  snapshot: {
    shape: 'snap-2',
    value: { default: {
      checkedAt: NOW,
      error: null,
      vms: [
        { name: 'h3-run', zone: 'us-east1-b', machine: 'g4-standard-48', status: 'RUNNING', isSpot: true, startedAt: NOW - 90 * 60_000, diskGb: 200 },
        { name: 'old-box', zone: 'us-west1-a', machine: 'g2-standard-8', status: 'TERMINATED', isSpot: true, startedAt: null, diskGb: 50 },
      ],
    } },
  },
  now: { shape: 'now-1', value: NOW },
  autodl: {
    shape: 'autodl-1',
    value: {
      label: '子账号',
      initial: 500,
      balance: 487.5,
      consumption: 12.5,
      checkedAt: NOW,
      error: null,
      instances: [
        { uuid: 'ab12cd34-ef56', name: 'pro-test', status: 'running', gpu: 'RTX PRO 6000', gpus: 1, chargeType: 'payg', startMode: 'gpu', startedAt: new Date(NOW - 30 * 60_000).toISOString(), pricePerHour: 8.36 },
        { uuid: 'zz99yy88-xx77', name: 'old', status: 'shutdown', gpu: 'RTX 6000D', gpus: 1, chargeType: 'payg', startMode: '', startedAt: null, pricePerHour: 6.46 },
      ],
    },
  },
  colab: {
    shape: 'colab-3',
    value: {
      checkedAt: NOW,
      viaHostProxy: true,
      error: null,
      accounts: [
        { label: '号 1', home: '/root', isMain: true, balance: 812.5, ratePerHour: 9, active: 1, error: null },
        { label: '号 2', home: '/root/colab-acct2', isMain: false, balance: 300, ratePerHour: 0, active: 0, error: null },
      ],
    },
  },
  storage: {
    shape: 'storage-3',
    value: { default: {
      checkedAt: NOW,
      error: null,
      items: [{ kind: 'image', name: 'example-image-20261024', gib: 48, location: 'us', usdPerMonth: 2.4, createdAt: NOW - 30 * 86_400_000 }],
    } },
  },
  credit: {
    shape: 'credit-3',
    value: { default: {
      baselineUsd: 166.66,
      baselineAt: NOW - 86_400_000,
      lots: [],
      vmUsd: 2.15,
      diskUsd: 0.05,
      storageUsd: 0.2,
      last7dUsd: 12.25,
      vmHours: 1.5,
      factor: 1.04,
      checkedAt: NOW,
      error: null,
    } },
  },
}

test('both columns draw, with a running VM and a billed Colab runtime', async ($, on) => {
  on('state.get', (_, e) => {
    const key = (e as { key: string }).key
    return { value: { value: SEED[key], version: 1 } }
  })

  for (const surface of ['desktop', 'terminal'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })

    expect((await ui.find({ type: 'Text', text: /GCP 赠金余额/ }))?.text).toBeTruthy()
    expect((await ui.find({ type: 'Text', text: /≈ \$/ }))?.text).toContain('$')
    expect((await ui.find({ type: 'Text', text: /h3-run/ }))?.text).toContain('超过 1 小时')
    // 1.5 h at 1.43 USD/h in us-east1 = $2.15; no NaN anywhere.
    expect((await ui.find({ type: 'Text', text: /g4-standard-48 · us-east1-b/ }))?.text).toContain('$2.15')
    expect(await ui.find({ type: 'Text', text: /NaN/ })).toBeFalsy()
    expect((await ui.find({ type: 'Text', text: /example-image/ }))?.text).toContain('48 GiB')
    expect((await ui.find({ type: 'Text', text: /812\.5 CU/ }))?.text).toBeTruthy()
    expect((await ui.find({ type: 'Text', text: /1 个运行时在计费/ }))?.text).toBeTruthy()
    // Two accounts: each named, both balances, and the total in the heading.
    expect((await ui.find({ type: 'Text', text: /^号 2$/ }))?.text).toBeTruthy()
    expect((await ui.find({ type: 'Text', text: /300\.0 CU/ }))?.text).toBeTruthy()
    expect((await ui.find({ type: 'Text', text: /2 个号 · 合计 1112\.5 CU/ }))?.text).toBeTruthy()
    expect((await ui.find({ type: 'Text', text: /WSL 直连外网不通/ }))?.text).toBeTruthy()
    // AutoDL: real balance, quota used, the running PRO 6000 at 30 min = ¥4.18, hours left = 487.5 / 8.36.
    expect((await ui.find({ type: 'Text', text: /AutoDL · 子账号/ }))?.text).toBeTruthy()
    expect((await ui.find({ type: 'Text', text: /^¥487\.50$/ }))?.text).toBeTruthy()
    expect((await ui.find({ type: 'Text', text: /额度 ¥500\.00 · 已用 ¥12\.50/ }))?.text).toBeTruthy()
    expect((await ui.find({ type: 'Text', text: /RTX PRO 6000 ×1 · 0:30/ }))?.text).toContain('本次约 ¥4.18')
    expect((await ui.find({ type: 'Text', text: /余额约 58 小时用完/ }))?.text).toBeTruthy()
    await ui.unmount()
  }
})

test('a short pane splits into two columns, a tall one stays single', async ($, on) => {
  on('state.get', (_, e) => {
    const key = (e as { key: string }).key
    return { value: { value: SEED[key], version: 1 } }
  })

  const directions = async (bodyRows: number) => {
    const ui = await $.ui.mount({
      ...PANE,
      surface: 'desktop',
      props: { ...PANE.props, bodyColumns: 33, scroll: { offset: 0, bodyRows } },
    })
    const boxes = await ui.findAll({ type: 'Box' })
    const dirs = boxes.map(b => b.props.flexDirection)
    await ui.unmount()
    return dirs
  }

  // The refresh line is always a row; the columns add a second one only when split.
  const rows = (dirs: unknown[]) => dirs.filter(d => d === 'row').length
  expect(rows(await directions(20))).toBe(2)
  expect(rows(await directions(200))).toBe(1)
})

const DAY = 86_400_000

// Two GCP accounts. Account 1 has three dated credits: $125.50 ends in 40 days, and at $0.91 a day
// only $36.40 of it gets used, so $89.10 is lost. Account 2 has no baseline yet.
const TWO_ACCOUNTS: Record<string, unknown> = {
  ...SEED,
  accounts: { shape: 'accounts-1', value: [{ config: 'default', label: '号 1' }, { config: 'gcp2', label: '号 2' }] },
  snapshot: {
    shape: 'snap-2',
    value: {
      default: { checkedAt: NOW, error: null, vms: [] },
      gcp2: { checkedAt: NOW, error: null, vms: [] },
    },
  },
  storage: {
    shape: 'storage-3',
    value: {
      default: { checkedAt: NOW, error: null, items: [] },
      gcp2: { checkedAt: NOW, error: null, items: [] },
    },
  },
  credit: {
    shape: 'credit-3',
    value: {
      default: {
        baselineUsd: 145.50,
        baselineAt: NOW,
        lots: [
          { usd: 125.50, expiresAt: NOW + 40 * DAY },
          { usd: 10, expiresAt: NOW + 333 * DAY },
          { usd: 10, expiresAt: NOW + 363 * DAY },
        ],
        vmUsd: 0,
        diskUsd: 0,
        storageUsd: 0,
        last7dUsd: 6.37,
        vmHours: 0,
        factor: 1,
        checkedAt: NOW,
        error: null,
      },
    },
  },
}

test('two GCP accounts, credit end dates and money that will expire unused', async ($, on) => {
  on('state.get', (_, e) => {
    const key = (e as { key: string }).key
    return { value: { value: TWO_ACCOUNTS[key], version: 1 } }
  })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /^号 1 · GCP 赠金余额/ }))?.text).toBeTruthy()
  expect((await ui.find({ type: 'Text', text: /^号 2 · GCP 赠金余额/ }))?.text).toBeTruthy()
  expect((await ui.find({ type: 'Text', text: /≈ \$145\.50/ }))?.text).toBeTruthy()
  const ends = (await ui.find({ type: 'Text', text: /^到期/ }))?.text ?? ''
  expect(ends).toContain('$125.50')
  expect(ends).toContain('（40 天）')
  expect((await ui.find({ type: 'Text', text: /到期前用不完会作废/ }))?.text).toContain('$89.10')
  expect((await ui.find({ type: 'Text', text: /gcp-credit 号2/ }))?.text).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /NaN|Infinity/ })).toBeFalsy()
  await ui.unmount()
})

test('/gcp-credit stores dated credits per account and leaves the other account alone', async ($, on) => {
  const state: Record<string, unknown> = {
    accounts: { shape: 'accounts-1', value: [{ config: 'default', label: '号 1' }, { config: 'gcp2', label: '号 2' }] },
    snapshot: { shape: 'snap-2', value: {} },
    storage: { shape: 'storage-3', value: {} },
    credit: { shape: 'credit-3', value: {} },
    now: { shape: 'now-1', value: NOW },
  }
  let version = 1
  const main = { usd: 125.50, at: NOW - DAY, factor: 1.038, lots: [{ usd: 125.50, expires: '2027-01-15' }] }
  let file = JSON.stringify(main)
  on('state.get', (_, e) => ({ value: { value: state[(e as { key: string }).key], version } }))
  on('state.set', (_, e) => {
    const w = e as { key: string; value: unknown }
    state[w.key] = w.value
    version += 1
    return { value: { isSet: true, version } }
  })
  on('fs.exists', () => ({ value: true }))
  on('fs.read', () => ({ value: file }))
  on('fs.write', (_, e) => {
    file = (e as { text: string }).text
    return { value: undefined }
  })
  on('env.get', () => ({ value: 'C:\Users\test' }))
  on('clock.now', () => ({ value: NOW }))
  on('process.run', () => ({ value: { exitCode: 0, stdout: '[]', stderr: '' } }))
  on('ui.open', () => ({ value: undefined }))

  const res = await $.command.run({ command: 'gcp-credit', args: '号 2 300@2027-3-1 5' })
  expect(res?.text).toContain('号 2')
  expect(res?.text).toContain('$305.00')
  const saved = JSON.parse(file) as { usd: number; lots: unknown; accounts: Record<string, { lots: unknown }> }
  // Account 1 stays at the top level, unchanged, so older versions of the pane still read it.
  expect(saved.usd).toBe(125.50)
  expect(saved.lots).toEqual(main.lots)
  expect(saved.accounts.gcp2?.lots).toEqual([{ usd: 300, expires: '2027-03-01' }, { usd: 5, expires: null }])

  // A new monthly credit appears and the old one went down by $10: only the matched credit counts as spending.
  const again = await $.command.run({ command: 'gcp-credit', args: '115.50@2027-01-15 10@2027-12-04' })
  expect(again?.text).toContain('$125.50')
  expect((JSON.parse(file) as { accounts: Record<string, unknown> }).accounts.gcp2).toBeTruthy()

  expect((await $.command.run({ command: 'gcp-credit', args: '10@2027-02-30' }))?.text).toContain('日期不对')
  expect((await $.command.run({ command: 'gcp-credit', args: '号 9 10' }))?.text).toContain('没有这个号')
})
