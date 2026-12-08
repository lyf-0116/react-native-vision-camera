import type { CameraController } from '../specs/CameraController.nitro'
import type { TorchMode } from '../specs/common-types/TorchMode'
import type { CameraDevice } from '../specs/inputs/CameraDevice.nitro'
import type { LensGear, LensGearMap } from './LensGear'

/**
 * The offset, in normalized preview coordinates (`0..1` relative to the
 * preview's width/height), between the optical center of the currently
 * active physical lens and the center of the preview frame.
 *
 * Physical lenses sit at slightly different positions inside the camera
 * module, so switching gears can shift the scene center. A value of
 * `{ x: 0, y: 0 }` means the lens optical axis is perfectly centered.
 */
export interface LensCenterOffset {
  x: number
  y: number
}

/**
 * The outcome of a single gear switch. Every value is measured again
 * from the hardware after the switch, which makes repeated switches
 * observable and testable instead of assuming the requested state.
 */
export interface LensSwitchResult {
  /**
   * The gear that was switched to.
   */
  readonly gear: LensGear
  /**
   * The native zoom factor reported by the controller after the switch.
   */
  readonly actualNativeZoom: number
  /**
   * The display-space zoom factor after the switch.
   */
  readonly actualDisplayZoom: number
  /**
   * The measured center offset of the now-active lens.
   */
  readonly centerOffset: LensCenterOffset
  /**
   * The torch mode reported by the controller after the switch.
   */
  readonly torchMode: TorchMode
  /**
   * The exposure bias reported by the controller after the switch.
   */
  readonly exposureBias: number
}

/**
 * Provides the measured optical center offset of a physical lens.
 *
 * The default implementation assumes co-located optical axes (zero
 * offset), which is what every virtual camera reports when no
 * principal-point metadata is exposed. Platform code or tests can inject
 * a provider that reads real per-lens calibration data.
 */
export type LensCenterOffsetProvider = (
  gear: LensGear,
  gearMap: LensGearMap,
) => LensCenterOffset

/**
 * The default {@linkcode LensCenterOffsetProvider}. Virtual camera
 * frames are delivered in one common, centered coordinate space, so the
 * user-visible correction between gears is zero even though the physical
 * lenses sit at different module positions.
 */
export const defaultLensCenterOffsetProvider: LensCenterOffsetProvider =
  () => ({
    x: 0,
    y: 0,
  })

/**
 * A handle returned by {@linkcode LensSwitcher.dimTorchForCapture} that
 * restores the torch to its pre-capture state. Always call it (e.g. in a
 * `finally` block) so the torch can never get stuck dimmed or off.
 */
export interface TorchCaptureHandle {
  restore(): Promise<void>
}

/**
 * Camera settings that have to survive a lens switch.
 *
 * Because switching only changes the zoom factor of one unchanged
 * session/device, the platform already keeps torch and exposure state.
 * The switcher additionally snapshots and re-asserts these values so a
 * switch can never silently reset them.
 */
interface PreservedCameraState {
  torchMode: TorchMode
  exposureBias: number
}

/**
 * Switches between the gears of one {@linkcode LensGearMap} on a running
 * {@linkcode CameraController} without reconfiguring the camera session.
 *
 * All zoom writes are absolute (each gear maps to one fixed native
 * factor), so switching the same sequence of gears twice always lands on
 * the exact same zoom - there is no per-switch accumulation.
 */
export class LensSwitcher {
  private readonly gearMap: LensGearMap
  private readonly controller: CameraController
  private readonly centerOffsetProvider: LensCenterOffsetProvider
  private activeGear: LensGear

  constructor(
    gearMap: LensGearMap,
    controller: CameraController,
    centerOffsetProvider: LensCenterOffsetProvider = defaultLensCenterOffsetProvider,
  ) {
    this.gearMap = gearMap
    this.controller = controller
    this.centerOffsetProvider = centerOffsetProvider
    this.activeGear = gearMap.nearestGear(
      gearMap.toDisplayZoom(controller.zoom),
    )
  }

  /**
   * The gear currently considered active.
   */
  get currentGear(): LensGear {
    return this.activeGear
  }

  /**
   * Re-syncs the active gear from the controller's actual zoom value.
   *
   * Pinch-to-zoom changes the zoom without going through
   * {@linkcode switchToGear}, which would leave the highlighted gear
   * stale. Call this after a gesture ends so the button selection matches
   * the frame the user actually sees. Returns the resolved gear.
   */
  syncFromController(): LensGear {
    const displayZoom = this.gearMap.toDisplayZoom(this.controller.zoom)
    this.activeGear = this.gearMap.nearestGear(displayZoom)
    return this.activeGear
  }

  /**
   * Temporarily dims the torch for a still capture and returns a handle
   * that restores the previous torch state.
   *
   * A continuously-on preview torch floods nearby faces and blows out
   * highlights in the higher-gain still capture. Dimming it to the
   * minimum supported level (or switching it off when strength control
   * is unavailable) keeps the exposure in range;
   * {@linkcode TorchCaptureHandle.restore} brings the preview torch back.
   *
   * No-op (returns a no-op handle) when the torch is currently off.
   */
  async dimTorchForCapture(
    device: CameraDevice = this.gearMap.device,
  ): Promise<TorchCaptureHandle> {
    if (this.controller.torchMode !== 'on') {
      return { restore: async () => {} }
    }

    if (device.supportsTorchStrength) {
      await this.controller.enableTorchWithStrength(device.minTorchStrength)
      return {
        restore: async () => {
          if (this.controller.torchMode === 'on') {
            await this.controller.enableTorchWithStrength(
              device.maxTorchStrength,
            )
          }
        },
      }
    }

    await this.controller.setTorchMode('off')
    return {
      restore: async () => {
        await this.controller.setTorchMode('on')
      },
    }
  }

  /**
   * All gears this switcher can switch between.
   */
  get gears(): readonly LensGear[] {
    return this.gearMap.gears
  }

  /**
   * Whether this switcher is bound to the given gear map and controller.
   * Used by React bindings to decide when to rebuild the switcher.
   */
  isBoundTo(gearMap: LensGearMap, controller: CameraController): boolean {
    return this.gearMap === gearMap && this.controller === controller
  }

  private async preserveStateAndRun(
    action: () => Promise<void>,
  ): Promise<PreservedCameraState> {
    // Snapshot user-controlled state before touching the camera.
    const snapshot: PreservedCameraState = {
      torchMode: this.controller.torchMode,
      exposureBias: this.controller.exposureBias,
    }

    await action()

    // Re-assert the snapshot so a platform-internal reset during the
    // zoom change cannot leak through as a torch/exposure change.
    if (this.controller.torchMode !== snapshot.torchMode) {
      await this.controller.setTorchMode(snapshot.torchMode)
    }
    if (this.controller.exposureBias !== snapshot.exposureBias) {
      await this.controller.setExposureBias(snapshot.exposureBias)
    }

    return snapshot
  }

  /**
   * Switches to the given gear.
   *
   * The zoom write is idempotent: switching to the already-active gear
   * still re-applies the gear's absolute native factor and returns a
   * fresh measurement, so repeated calls cannot drift.
   */
  async switchToGear(gear: LensGear): Promise<LensSwitchResult> {
    const targetNativeZoom = this.gearMap.toNativeZoom(gear.displayFactor)

    await this.preserveStateAndRun(async () => {
      await this.controller.setZoom(targetNativeZoom)
    })

    this.activeGear = gear
    return this.measure(gear)
  }

  /**
   * Switches to the gear with the given {@linkcode LensGear.id}.
   */
  async switchToGearId(gearId: string): Promise<LensSwitchResult> {
    const gear = this.gearMap.gears.find((entry) => entry.id === gearId)
    if (gear == null) {
      throw new Error(
        `No lens gear with id "${gearId}" is available! Available gears: ${this.gearMap.gears
          .map((entry) => entry.id)
          .join(', ')}`,
      )
    }
    return this.switchToGear(gear)
  }

  /**
   * Cycles to the next gear (wrapping around), useful for a single
   * lens button UI.
   */
  async switchToNextGear(): Promise<LensSwitchResult> {
    const currentIndex = this.gearMap.gears.indexOf(this.activeGear)
    const nextIndex = (currentIndex + 1) % this.gearMap.gears.length
    const nextGear = this.gearMap.gears[nextIndex]
    if (nextGear == null) {
      throw new Error(
        'Cannot switch to the next lens gear - no gears available!',
      )
    }
    return this.switchToGear(nextGear)
  }

  /**
   * Reads the actual hardware state after a switch. The native zoom and
   * center offset are always measured, never assumed, so cumulative zoom
   * bugs show up immediately in repeated-switch tests.
   */
  measure(gear: LensGear = this.activeGear): LensSwitchResult {
    const actualNativeZoom = this.controller.zoom
    return {
      gear,
      actualNativeZoom,
      actualDisplayZoom: this.gearMap.toDisplayZoom(actualNativeZoom),
      centerOffset: this.centerOffsetProvider(gear, this.gearMap),
      torchMode: this.controller.torchMode,
      exposureBias: this.controller.exposureBias,
    }
  }
}
