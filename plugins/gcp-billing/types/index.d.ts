export type Vm = {
  name: string
  zone: string
  machine: string
  status: string
  isSpot: boolean
  startedAt: number | null
  diskGb: number
}

export type Snapshot = {
  vms: Vm[]
  checkedAt: number
  error: string | null
}

export type StorageItem = {
  kind: 'image' | 'disk' | 'snapshot' | 'machine-image'
  name: string
  gib: number
  location: string
  usdPerMonth: number
  createdAt: number | null
}

// One credit in Billing > Credits: what was left when the baseline was set, and its end date (null = none given).
export type CreditLot = {
  usd: number
  expiresAt: number | null
}

export type Credit = {
  baselineUsd: number
  baselineAt: number
  lots: CreditLot[]
  vmUsd: number
  diskUsd: number
  storageUsd: number
  last7dUsd: number
  vmHours: number
  factor: number
  checkedAt: number
  error: string | null
}

export type Storage = {
  items: StorageItem[]
  checkedAt: number
  error: string | null
}

// One Colab account = one WSL home folder holding that account's login.
export type ColabAccount = {
  label: string
  home: string
  isMain: boolean
  balance: number | null
  ratePerHour: number | null
  active: number | null
  error: string | null
}

export type Colab = {
  accounts: ColabAccount[]
  checkedAt: number
  // WSL could not reach Google directly, so the query went through the proxy port on the Windows host.
  viaHostProxy: boolean
  error: string | null
}

// AutoDL (domestic GPU rental), read through a local CLI's `pane` command. Money in CNY.
export type AutodlInstance = {
  uuid: string
  name: string
  status: string
  gpu: string
  gpus: number | null
  chargeType: string
  startMode: string
  // ISO time with offset, null when the instance is off
  startedAt: string | null
  pricePerHour: number | null
}

export type Autodl = {
  label: string
  // the quota the account started with (from the local config), for "used so far"
  initial: number | null
  balance: number | null
  consumption: number | null
  instances: AutodlInstance[]
  checkedAt: number
  error: string | null
}

// One GCP account = one gcloud configuration that has an account and a project set.
export type GcpAccount = {
  config: string
  label: string
}

declare module 'claude-code' {
  interface PluginState {
    'gcp-billing': {
      // Per-account state is keyed by gcloud configuration name.
      accounts: Shaped<GcpAccount[]>
      snapshot: Shaped<Record<string, Snapshot>>
      now: Shaped<number>
      colab: Shaped<Colab | null>
      autodl: Shaped<Autodl | null>
      storage: Shaped<Record<string, Storage>>
      credit: Shaped<Record<string, Credit>>
    }
  }
}
