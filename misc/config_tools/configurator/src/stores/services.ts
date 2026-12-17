// SPDX-License-Identifier: BSD-3-Clause

import { markRaw } from 'vue'
import type { PiniaPlugin } from 'pinia'
import type { EnginePort } from '../engine/types'
import type { PlatformPorts } from '../platform/types'

export interface ServicePorts {
  engine: EnginePort
  platform: PlatformPorts
}

declare module 'pinia' {
  export interface PiniaCustomProperties {
    $engine: EnginePort
    $platform: PlatformPorts
  }
}

declare module '@vue/runtime-core' {
  export interface ComponentCustomProperties {
    $engine: EnginePort
    $platform: PlatformPorts
  }
}

export function createServicePlugin({ engine, platform }: ServicePorts): PiniaPlugin {
  return ({ app, store }) => {
    store.$engine = markRaw(engine)
    store.$platform = markRaw(platform)
    app.config.globalProperties.$engine = engine
    app.config.globalProperties.$platform = platform
  }
}
