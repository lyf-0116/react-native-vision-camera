import {
  beforeAll,
  describe,
  expect,
  it,
  waitUntil,
} from 'react-native-harness'
import {
  type CameraDevice,
  type CameraDeviceFactory,
  CommonResolutions,
  createLensGearMap,
  LensSwitcher,
  VisionCamera,
} from 'react-native-vision-camera'
import { provider as workletsProvider } from 'react-native-vision-camera-worklets'
import { createSynchronizable, scheduleOnRN } from 'react-native-worklets'
import { deferred, withTimeout } from './test-utils'

describe('VisionCamera - Lens Switching', () => {
  let factory: CameraDeviceFactory
  let backDevice: CameraDevice

  beforeAll(async () => {
    await VisionCamera.requestCameraPermission()
    expect(VisionCamera.cameraPermissionStatus).toBe('authorized')
    factory = await VisionCamera.createDeviceFactory()
    const back = factory.getDefaultCamera('back')
    expect(back).toBeDefined()
    backDevice = back as CameraDevice
  })

  it('builds one fixed native zoom factor per lens gear', (context) => {
    if (!backDevice.isVirtualDevice) {
      return context.skip(
        'lens gears: back camera is not a virtual multi-camera',
      )
    }
    const gearMap = createLensGearMap(backDevice)

    expect(gearMap.gears.length).toBe(backDevice.physicalDevices.length)
    // Gears are ordered wide -> tele.
    for (let i = 1; i < gearMap.gears.length; i++) {
      const current = gearMap.gears[i]
      const previous = gearMap.gears[i - 1]
      if (current == null || previous == null) {
        throw new Error('gear map returned a sparse gear list')
      }
      expect(current.displayFactor).toBeGreaterThan(previous.displayFactor)
      expect(current.nativeFactor).toBeGreaterThanOrEqual(previous.nativeFactor)
    }

    // Display <-> native conversion is an invertible linear mapping.
    for (const gear of gearMap.gears) {
      const roundTripped = gearMap.toDisplayZoom(
        gearMap.toNativeZoom(gear.displayFactor),
      )
      expect(roundTripped).toBeCloseTo(gear.displayFactor, 5)
    }

    // The wide-angle reference gear always maps to native zoom 1.0.
    expect(gearMap.neutralGear.nativeFactor).toBeCloseTo(1, 5)
  })

  it('switches to every gear without reconfiguring the session', async (context) => {
    if (!backDevice.isVirtualDevice) {
      return context.skip(
        'lens gears: back camera is not a virtual multi-camera',
      )
    }
    const gearMap = createLensGearMap(backDevice)
    if (gearMap.gears.length < 2) {
      return context.skip(
        'lens gears: device exposes fewer than two physical lenses',
      )
    }

    const session = await VisionCamera.createCameraSession(false)
    const photoOutput = VisionCamera.createPhotoOutput({
      targetResolution: CommonResolutions.HD_4_3,
      containerFormat: 'jpeg',
      quality: 0.8,
      qualityPrioritization: 'balanced',
    })
    const [controller] = await session.configure([
      {
        input: backDevice,
        outputs: [{ output: photoOutput, mirrorMode: 'auto' }],
        constraints: [],
      },
    ])
    if (controller == null) throw new Error('no controller')
    await session.start()

    try {
      const switcher = new LensSwitcher(gearMap, controller)
      for (const gear of gearMap.gears) {
        const result = await switcher.switchToGear(gear)
        // The 3x frame must be an exact proportional crop of the 1x
        // frame: the applied native zoom equals the gear's fixed factor.
        expect(result.actualNativeZoom).toBeCloseTo(gear.nativeFactor, 4)
        expect(result.gear.id).toBe(gear.id)
        expect(result.centerOffset.x).toBeCloseTo(0, 6)
        expect(result.centerOffset.y).toBeCloseTo(0, 6)
      }
    } finally {
      await session.stop()
    }
  })

  it('keeps the same native zoom across ten repeated switch rounds', async (context) => {
    if (!backDevice.isVirtualDevice) {
      return context.skip(
        'lens gears: back camera is not a virtual multi-camera',
      )
    }
    const gearMap = createLensGearMap(backDevice)
    if (gearMap.gears.length < 2) {
      return context.skip(
        'lens gears: device exposes fewer than two physical lenses',
      )
    }

    const session = await VisionCamera.createCameraSession(false)
    const photoOutput = VisionCamera.createPhotoOutput({
      targetResolution: CommonResolutions.HD_4_3,
      containerFormat: 'jpeg',
      quality: 0.8,
      qualityPrioritization: 'balanced',
    })
    const [controller] = await session.configure([
      {
        input: backDevice,
        outputs: [{ output: photoOutput, mirrorMode: 'auto' }],
        constraints: [],
      },
    ])
    if (controller == null) throw new Error('no controller')
    await session.start()

    try {
      const switcher = new LensSwitcher(gearMap, controller)
      // Record the first-round native zoom of each gear.
      const firstRound = new Map<string, number>()
      for (const gear of gearMap.gears) {
        const result = await switcher.switchToGear(gear)
        firstRound.set(gear.id, result.actualNativeZoom)
      }

      // Nine more full rounds: zoom must never accumulate or drift.
      for (let round = 0; round < 9; round++) {
        for (const gear of gearMap.gears) {
          const result = await switcher.switchToGear(gear)
          const expected = firstRound.get(gear.id)
          expect(expected).toBeDefined()
          expect(result.actualNativeZoom).toBeCloseTo(expected ?? 0, 4)
        }
      }
    } finally {
      await session.stop()
    }
  })

  it('preserves torch mode and exposure bias across repeated switches', async (context) => {
    if (!backDevice.isVirtualDevice) {
      return context.skip(
        'lens gears: back camera is not a virtual multi-camera',
      )
    }
    if (!backDevice.hasTorch) {
      return context.skip('lens state: device has no torch')
    }
    const gearMap = createLensGearMap(backDevice)
    if (gearMap.gears.length < 2) {
      return context.skip(
        'lens gears: device exposes fewer than two physical lenses',
      )
    }

    const session = await VisionCamera.createCameraSession(false)
    const photoOutput = VisionCamera.createPhotoOutput({
      targetResolution: CommonResolutions.HD_4_3,
      containerFormat: 'jpeg',
      quality: 0.8,
      qualityPrioritization: 'balanced',
    })
    const [controller] = await session.configure([
      {
        input: backDevice,
        outputs: [{ output: photoOutput, mirrorMode: 'auto' }],
        constraints: [],
      },
    ])
    if (controller == null) throw new Error('no controller')
    await session.start()

    try {
      // Establish a non-default user state before any switch.
      const targetExposure = backDevice.supportsExposureBias ? 1 : 0
      if (backDevice.supportsExposureBias) {
        await controller.setExposureBias(targetExposure)
      }
      await controller.setTorchMode('on')
      expect(controller.torchMode).toBe('on')

      const switcher = new LensSwitcher(gearMap, controller)
      for (let round = 0; round < 2; round++) {
        for (const gear of gearMap.gears) {
          const result = await switcher.switchToGear(gear)
          // The torch must stay lit and exposure must not reset to 0.
          expect(result.torchMode).toBe('on')
          if (backDevice.supportsExposureBias) {
            expect(result.exposureBias).toBe(targetExposure)
          }
        }
      }

      await controller.setTorchMode('off')
    } finally {
      await session.stop()
    }
  })

  it('re-applying the same gear twice lands on the identical native zoom', async (context) => {
    if (!backDevice.isVirtualDevice) {
      return context.skip(
        'lens gears: back camera is not a virtual multi-camera',
      )
    }
    const gearMap = createLensGearMap(backDevice)
    if (gearMap.gears.length < 2) {
      return context.skip(
        'lens gears: device exposes fewer than two physical lenses',
      )
    }

    const session = await VisionCamera.createCameraSession(false)
    const photoOutput = VisionCamera.createPhotoOutput({
      targetResolution: CommonResolutions.HD_4_3,
      containerFormat: 'jpeg',
      quality: 0.8,
      qualityPrioritization: 'balanced',
    })
    const [controller] = await session.configure([
      {
        input: backDevice,
        outputs: [{ output: photoOutput, mirrorMode: 'auto' }],
        constraints: [],
      },
    ])
    if (controller == null) throw new Error('no controller')
    await session.start()

    try {
      const switcher = new LensSwitcher(gearMap, controller)
      const telephoto = gearMap.gears[gearMap.gears.length - 1]
      if (telephoto == null) throw new Error('no telephoto gear')

      const first = await switcher.switchToGear(telephoto)
      const second = await switcher.switchToGear(telephoto)
      // The exact bug from the report: second 3x press zoomed in further.
      expect(second.actualNativeZoom).toBeCloseTo(first.actualNativeZoom, 5)
      expect(second.actualNativeZoom).toBeCloseTo(telephoto.nativeFactor, 4)
    } finally {
      await session.stop()
    }
  })

  it('never gaps the preview stream for more than 200ms while switching', async (context) => {
    if (!backDevice.isVirtualDevice) {
      return context.skip(
        'lens gears: back camera is not a virtual multi-camera',
      )
    }
    const gearMap = createLensGearMap(backDevice)
    if (gearMap.gears.length < 2) {
      return context.skip(
        'lens gears: device exposes fewer than two physical lenses',
      )
    }

    const session = await VisionCamera.createCameraSession(false)
    const frameOutput = VisionCamera.createFrameOutput({
      targetResolution: CommonResolutions.VGA_16_9,
      pixelFormat: 'native',
      enablePreviewSizedOutputBuffers: false,
      enablePhysicalBufferRotation: false,
      enableCameraMatrixDelivery: false,
      allowDeferredStart: false,
      dropFramesWhileBusy: true,
    })
    const photoOutput = VisionCamera.createPhotoOutput({
      targetResolution: CommonResolutions.HD_4_3,
      containerFormat: 'jpeg',
      quality: 0.8,
      qualityPrioritization: 'balanced',
    })
    const [controller] = await session.configure([
      {
        input: backDevice,
        outputs: [
          { output: frameOutput, mirrorMode: 'auto' },
          { output: photoOutput, mirrorMode: 'auto' },
        ],
        constraints: [],
      },
    ])
    if (controller == null) throw new Error('no controller')

    // Records frame arrival timestamps on the JS thread. A gap larger
    // than 200ms between two consecutive frames is the observable
    // signature of a preview black-out during the switch.
    const frameTimestamps = createSynchronizable<number[]>([])
    const streamReady = deferred<void>()
    const recordFrame = () => {
      const timestamps = frameTimestamps.getBlocking()
      timestamps.push(Date.now())
      frameTimestamps.setBlocking(timestamps)
      if (timestamps.length >= 10) {
        streamReady.resolve()
      }
    }

    const runtime = workletsProvider.createRuntimeForThread(frameOutput.thread)
    runtime.setOnFrameCallback(frameOutput, (frame) => {
      'worklet'
      scheduleOnRN(recordFrame)
      frame.dispose()
    })

    await session.start()
    try {
      await withTimeout(streamReady.promise, 15_000, 'preview stream startup')

      const switcher = new LensSwitcher(gearMap, controller)
      for (const gear of gearMap.gears) {
        await switcher.switchToGear(gear)
      }
      // Wait for the pipeline to deliver post-switch frames.
      await waitUntil(() => frameTimestamps.getBlocking().length >= 20, {
        timeout: 15_000,
      })

      const timestamps = frameTimestamps.getBlocking()
      expect(timestamps.length).toBeGreaterThanOrEqual(20)
      for (let i = 1; i < timestamps.length; i++) {
        const gap = (timestamps[i] ?? 0) - (timestamps[i - 1] ?? 0)
        expect(gap).toBeLessThan(200)
      }
    } finally {
      runtime.setOnFrameCallback(frameOutput, undefined)
      await session.stop()
    }
  })

  it('keeps streaming at no less than 24 fps across repeated switches', async (context) => {
    if (!backDevice.isVirtualDevice) {
      return context.skip(
        'lens gears: back camera is not a virtual multi-camera',
      )
    }
    const gearMap = createLensGearMap(backDevice)
    if (gearMap.gears.length < 2) {
      return context.skip(
        'lens gears: device exposes fewer than two physical lenses',
      )
    }

    const session = await VisionCamera.createCameraSession(false)
    const frameOutput = VisionCamera.createFrameOutput({
      targetResolution: CommonResolutions.VGA_16_9,
      pixelFormat: 'native',
      enablePreviewSizedOutputBuffers: false,
      enablePhysicalBufferRotation: false,
      enableCameraMatrixDelivery: false,
      allowDeferredStart: false,
      dropFramesWhileBusy: true,
    })
    const [controller] = await session.configure([
      {
        input: backDevice,
        outputs: [{ output: frameOutput, mirrorMode: 'auto' }],
        constraints: [{ fps: 30 }],
      },
    ])
    if (controller == null) throw new Error('no controller')

    const frameCount = createSynchronizable(0)
    const streamReady = deferred<void>()
    const countFrame = () => {
      frameCount.setBlocking((prev) => prev + 1)
      if (frameCount.getBlocking() >= 10) {
        streamReady.resolve()
      }
    }
    const runtime = workletsProvider.createRuntimeForThread(frameOutput.thread)
    runtime.setOnFrameCallback(frameOutput, (frame) => {
      'worklet'
      scheduleOnRN(countFrame)
      frame.dispose()
    })

    await session.start()
    try {
      await withTimeout(streamReady.promise, 15_000, 'preview stream startup')

      const switcher = new LensSwitcher(gearMap, controller)
      const measurementStart = Date.now()
      const startCount = frameCount.getBlocking()
      // Two full gear rounds while frames keep arriving.
      for (let round = 0; round < 2; round++) {
        for (const gear of gearMap.gears) {
          await switcher.switchToGear(gear)
        }
      }
      await waitUntil(() => frameCount.getBlocking() - startCount >= 24, {
        timeout: 15_000,
      })
      const elapsedSeconds = (Date.now() - measurementStart) / 1000
      const deliveredFrames = frameCount.getBlocking() - startCount
      const measuredFps = deliveredFrames / elapsedSeconds
      // 24 fps is the accepted floor (target 28 fps); a switch must not
      // starve the preview pipeline below it.
      expect(measuredFps).toBeGreaterThanOrEqual(24)
    } finally {
      runtime.setOnFrameCallback(frameOutput, undefined)
      await session.stop()
    }
  })

  it('dims the torch for a capture and restores it afterwards', async (context) => {
    if (!backDevice.isVirtualDevice) {
      return context.skip(
        'lens gears: back camera is not a virtual multi-camera',
      )
    }
    if (!backDevice.hasTorch) {
      return context.skip('capture torch: device has no torch')
    }
    const gearMap = createLensGearMap(backDevice)

    const session = await VisionCamera.createCameraSession(false)
    const photoOutput = VisionCamera.createPhotoOutput({
      targetResolution: CommonResolutions.HD_4_3,
      containerFormat: 'jpeg',
      quality: 0.8,
      qualityPrioritization: 'balanced',
    })
    const [controller] = await session.configure([
      {
        input: backDevice,
        outputs: [{ output: photoOutput, mirrorMode: 'auto' }],
        constraints: [],
      },
    ])
    if (controller == null) throw new Error('no controller')
    await session.start()

    try {
      await controller.setTorchMode('on')
      const switcher = new LensSwitcher(gearMap, controller)

      const handle = await switcher.dimTorchForCapture()
      // While capturing, the torch must not keep flooding the scene at
      // full preview brightness.
      if (backDevice.supportsTorchStrength) {
        expect(controller.torchStrength).toBeCloseTo(
          backDevice.minTorchStrength,
          5,
        )
      } else {
        expect(controller.torchMode).toBe('off')
      }

      await handle.restore()
      // The preview torch comes back after the capture finishes.
      expect(controller.torchMode).toBe('on')

      await controller.setTorchMode('off')
    } finally {
      await session.stop()
    }
  })
})
