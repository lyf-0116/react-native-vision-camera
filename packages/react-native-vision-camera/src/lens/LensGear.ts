import type { CameraDevice } from '../specs/inputs/CameraDevice.nitro'

/**
 * A single, user-visible lens gear (e.g. the `0.5x`, `1x` or `3x` button).
 *
 * A gear describes a lens in **display space** - the zoom factor a user
 * reads off the button. To drive the active {@linkcode CameraDevice} the
 * display factor has to be converted into the device's native
 * `videoZoomFactor` / CameraX zoom-ratio space via
 * {@linkcode LensGearMap.toNativeZoom}.
 */
export interface LensGear {
  /**
   * A stable identifier for this gear, derived from the physical
   * device type (e.g. `'ultra-wide-angle'`, `'wide-angle'`, `'telephoto'`).
   */
  readonly id: string
  /**
   * The user-displayable zoom factor of this gear, e.g. `0.5`, `1` or `3`.
   */
  readonly displayFactor: number
  /**
   * The zoom factor that has to be applied to the active virtual
   * {@linkcode CameraDevice} so that this gear's physical lens becomes
   * the active lens at its own neutral (1x) crop.
   */
  readonly nativeFactor: number
  /**
   * The physical camera device backing this gear, if one is exposed.
   * This is only metadata - switching never reconfigures the session.
   */
  readonly physicalDevice?: CameraDevice
}

/**
 * The fully resolved description of how the user-visible lens gears map
 * onto one virtual {@linkcode CameraDevice}.
 *
 * All values are absolute. Re-applying the same gear always produces the
 * same native zoom factor - there is no accumulated state, so repeatedly
 * switching between gears can never drift or "stack" a zoom level.
 */
export interface LensGearMap {
  /**
   * The virtual (multi-camera) device all gears are switched on.
   */
  readonly device: CameraDevice
  /**
   * All available gears, ordered from the widest (smallest display factor)
   * to the longest (largest display factor).
   */
  readonly gears: LensGear[]
  /**
   * The gear representing the wide-angle (1x) reference lens.
   */
  readonly neutralGear: LensGear
  /**
   * Converts a user-displayable zoom factor into the native zoom space
   * of {@linkcode LensGearMap.device}.
   */
  toNativeZoom(displayFactor: number): number
  /**
   * Converts a native zoom factor of {@linkcode LensGearMap.device}
   * back into a user-displayable zoom factor.
   */
  toDisplayZoom(nativeZoom: number): number
  /**
   * Returns the gear whose display factor is closest to the given
   * user-displayable zoom factor.
   */
  nearestGear(displayFactor: number): LensGear
}

/**
 * The physical lens types that can back a rear multi-camera gear,
 * ordered from the widest field of view to the longest.
 */
const REAR_LENS_ORDER = ['ultra-wide-angle', 'wide-angle', 'telephoto'] as const

/**
 * The display factor assumed for each physical lens type when the
 * hardware does not expose a more precise value. These match the
 * conventional 0.5x / 1x / 3x rear camera labeling.
 */
const DEFAULT_DISPLAY_FACTORS: Record<
  (typeof REAR_LENS_ORDER)[number],
  number
> = {
  'ultra-wide-angle': 0.5,
  'wide-angle': 1,
  telephoto: 3,
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

/**
 * Builds the {@linkcode LensGearMap} for the given virtual
 * {@linkcode CameraDevice}.
 *
 * The mapping is derived purely from device metadata
 * (`zoomLensSwitchFactors`, physical focal lengths and the controller's
 * reported min/max zoom), never from a previously applied zoom value.
 * This guarantees that every gear resolves to one fixed native factor,
 * no matter how often the user switches back and forth.
 *
 * @throws If the device is not a virtual multi-camera device.
 */
export function createLensGearMap(
  device: CameraDevice,
  controllerZoomBounds: { minZoom: number; maxZoom: number } = {
    minZoom: device.minZoom,
    maxZoom: device.maxZoom,
  },
): LensGearMap {
  if (!device.isVirtualDevice || device.physicalDevices.length === 0) {
    throw new Error(
      `Lens gears require a virtual multi-camera device, but "${device.localizedName}" (${device.type}) is not one!`,
    )
  }

  const physical = [...device.physicalDevices].sort((left, right) => {
    const leftIndex = REAR_LENS_ORDER.indexOf(
      left.type as (typeof REAR_LENS_ORDER)[number],
    )
    const rightIndex = REAR_LENS_ORDER.indexOf(
      right.type as (typeof REAR_LENS_ORDER)[number],
    )
    return (
      (leftIndex === -1 ? Number.MAX_SAFE_INTEGER : leftIndex) -
      (rightIndex === -1 ? Number.MAX_SAFE_INTEGER : rightIndex)
    )
  })

  const wideDevice =
    physical.find((camera) => camera.type === 'wide-angle') ?? physical[0]
  if (wideDevice == null) {
    throw new Error(
      `Virtual multi-camera device "${device.localizedName}" exposes no physical cameras!`,
    )
  }
  const wideFocalLength = wideDevice?.focalLength

  // Resolve the native zoom factor at which each physical lens becomes
  // active at its own neutral crop. The wide-angle reference is always 1.
  //
  // Native space prefers the platform-reported virtual device
  // switch-over factors, because they already describe the exact
  // `videoZoomFactor`/zoom-ratio the OS uses to hand over between lenses
  // (and can be below 1.0 for the ultra-wide). Focal-length ratios and the
  // conventional labels are only fallbacks when the platform exposes
  // nothing.
  const nativeNeutralFactors = physical.map((camera, index): number => {
    if (camera === wideDevice) return 1

    // The first physical lens sits before the first switch-over point, so
    // switch factors are offset by one lens from the physical lens list.
    const switchFactor = device.zoomLensSwitchFactors[index - 1]
    if (switchFactor != null) return switchFactor

    if (
      wideFocalLength != null &&
      camera.focalLength != null &&
      wideFocalLength > 0
    ) {
      // Focal lengths give the exact optical ratio between two lenses.
      return camera.focalLength / wideFocalLength
    }

    const fallback =
      DEFAULT_DISPLAY_FACTORS[camera.type as (typeof REAR_LENS_ORDER)[number]]
    return fallback ?? 1
  })

  const gears: LensGear[] = physical.map((camera, index) => {
    const nativeFactor = clamp(
      nativeNeutralFactors[index] ?? 1,
      controllerZoomBounds.minZoom,
      controllerZoomBounds.maxZoom,
    )
    const defaultDisplay =
      DEFAULT_DISPLAY_FACTORS[camera.type as (typeof REAR_LENS_ORDER)[number]]
    // Display space is normalized against the wide-angle lens: a lens
    // with twice the wide focal length is displayed as 2x.
    const displayFactor =
      wideFocalLength != null &&
      camera.focalLength != null &&
      wideFocalLength > 0
        ? camera.focalLength / wideFocalLength
        : (defaultDisplay ?? nativeFactor)
    return {
      id: camera.type,
      displayFactor,
      nativeFactor,
      physicalDevice: camera,
    }
  })

  const neutralGear =
    gears.find((gear) => gear.physicalDevice === wideDevice) ??
    ((): LensGear => {
      const fallback = gears[0]
      if (fallback == null) {
        throw new Error(
          `Virtual multi-camera device "${device.localizedName}" produced no lens gears!`,
        )
      }
      return fallback
    })()

  // Native and display space only differ when the wide-angle lens is not
  // natively at zoom 1.0 (some platforms expose the virtual device starting
  // below 1.0). The multiplier keeps both spaces linear and invertible.
  const nativeToDisplay =
    neutralGear.nativeFactor > 0
      ? neutralGear.displayFactor / neutralGear.nativeFactor
      : 1

  const toNativeZoom = (displayFactor: number): number =>
    clamp(
      displayFactor / nativeToDisplay,
      controllerZoomBounds.minZoom,
      controllerZoomBounds.maxZoom,
    )

  const toDisplayZoom = (nativeZoom: number): number =>
    nativeZoom * nativeToDisplay

  const nearestGear = (displayFactor: number): LensGear => {
    let best: LensGear = neutralGear
    let bestDistance = Number.POSITIVE_INFINITY
    for (const gear of gears) {
      const distance = Math.abs(gear.displayFactor - displayFactor)
      if (distance < bestDistance) {
        bestDistance = distance
        best = gear
      }
    }
    return best
  }

  return {
    device,
    gears,
    neutralGear,
    toNativeZoom,
    toDisplayZoom,
    nearestGear,
  }
}
