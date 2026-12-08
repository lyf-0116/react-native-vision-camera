import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  createLensGearMap,
  type LensGear,
  type LensGearMap,
} from '../lens/LensGear'
import {
  type LensCenterOffsetProvider,
  LensSwitcher,
  type LensSwitchResult,
} from '../lens/LensSwitcher'
import type { CameraController } from '../specs/CameraController.nitro'
import type { CameraDevice } from '../specs/inputs/CameraDevice.nitro'

export interface UseLensSwitcherOptions {
  /**
   * Optional provider for measured per-lens center offsets. Defaults to
   * the centered (zero-offset) virtual-camera behavior.
   */
  centerOffsetProvider?: LensCenterOffsetProvider
}

export interface LensSwitcherState {
  /**
   * The resolved gear map for the device, or `undefined` when the device
   * is not a virtual multi-camera.
   */
  gearMap: LensGearMap | undefined
  /**
   * All available gears in wide-to-tele order.
   */
  gears: LensGear[]
  /**
   * The currently active gear.
   */
  activeGear: LensGear | undefined
  /**
   * Switches to the given gear and returns the post-switch measurement.
   */
  switchToGear: (gear: LensGear) => Promise<LensSwitchResult>
  /**
   * Switches to the gear with the given {@linkcode LensGear.id}.
   */
  switchToGearId: (gearId: string) => Promise<LensSwitchResult>
  /**
   * Cycles to the next gear, wrapping around after the last one.
   */
  switchToNextGear: () => Promise<LensSwitchResult>
  /**
   * Re-measures the active gear without changing anything.
   */
  measure: () => LensSwitchResult | undefined
  /**
   * Re-syncs the active gear from the controller's current zoom, e.g.
   * after a pinch-to-zoom gesture.
   */
  syncFromController: () => LensGear | undefined
  /**
   * The underlying imperative switcher, or `undefined` when the device
   * is not a virtual multi-camera. Use it for one-off actions such as
   * dimming the torch during a still capture.
   */
  switcher: LensSwitcher | undefined
}

/**
 * Drives the 0.5x / 1x / 3x lens gears of a virtual multi-camera
 * {@linkcode CameraDevice} through an existing {@linkcode CameraController}.
 *
 * Switching only writes an absolute zoom factor - the camera session is
 * never reconfigured, so there is no preview black-out, recordings keep
 * running uninterrupted and torch/exposure state is preserved. Repeated
 * switches always resolve to the same native zoom per gear.
 */
export function useLensSwitcher(
  device: CameraDevice | undefined,
  controller: CameraController | undefined,
  options: UseLensSwitcherOptions = {},
): LensSwitcherState {
  const centerOffsetProvider = options.centerOffsetProvider

  const gearMap = useMemo<LensGearMap | undefined>(() => {
    if (device == null || !device.isVirtualDevice) return undefined
    return createLensGearMap(device)
  }, [device])

  const switcherRef = useRef<LensSwitcher | undefined>(undefined)
  if (
    gearMap != null &&
    controller != null &&
    (switcherRef.current == null ||
      !switcherRef.current.isBoundTo(gearMap, controller))
  ) {
    switcherRef.current = new LensSwitcher(
      gearMap,
      controller,
      centerOffsetProvider,
    )
  }
  if (gearMap == null || controller == null) {
    switcherRef.current = undefined
  }

  const [activeGearId, setActiveGearId] = useState<string | undefined>(
    gearMap?.neutralGear.id,
  )

  // Reset the highlighted gear to the wide-angle reference whenever the
  // underlying device (and therefore the gear map) changes.
  useEffect(() => {
    setActiveGearId(gearMap?.neutralGear.id)
  }, [gearMap])

  const applyResult = useCallback((result: LensSwitchResult) => {
    setActiveGearId(result.gear.id)
    return result
  }, [])

  const switchToGear = useCallback(
    async (gear: LensGear) => {
      const switcher = switcherRef.current
      if (switcher == null) {
        throw new Error(
          'Cannot switch lens gears - the device is not a virtual multi-camera or the controller is not ready yet!',
        )
      }
      const result = await switcher.switchToGear(gear)
      return applyResult(result)
    },
    [applyResult],
  )

  const switchToGearId = useCallback(
    async (gearId: string) => {
      const switcher = switcherRef.current
      if (switcher == null) {
        throw new Error(
          'Cannot switch lens gears - the device is not a virtual multi-camera or the controller is not ready yet!',
        )
      }
      const result = await switcher.switchToGearId(gearId)
      return applyResult(result)
    },
    [applyResult],
  )

  const switchToNextGear = useCallback(async () => {
    const switcher = switcherRef.current
    if (switcher == null) {
      throw new Error(
        'Cannot switch lens gears - the device is not a virtual multi-camera or the controller is not ready yet!',
      )
    }
    const result = await switcher.switchToNextGear()
    return applyResult(result)
  }, [applyResult])

  const measure = useCallback(() => {
    return switcherRef.current?.measure()
  }, [])

  const syncFromController = useCallback(() => {
    const gear = switcherRef.current?.syncFromController()
    if (gear != null) {
      setActiveGearId(gear.id)
    }
    return gear
  }, [])

  return {
    gearMap,
    gears: gearMap?.gears ?? [],
    activeGear:
      gearMap?.gears.find((gear) => gear.id === activeGearId) ??
      switcherRef.current?.currentGear,
    switchToGear,
    switchToGearId,
    switchToNextGear,
    measure,
    syncFromController,
    switcher: switcherRef.current,
  }
}
