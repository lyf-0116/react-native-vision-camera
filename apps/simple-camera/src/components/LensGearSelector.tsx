import type React from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import type { LensGear } from 'react-native-vision-camera'

interface Props {
  gears: LensGear[]
  activeGear: LensGear | undefined
  onSelectGear: (gear: LensGear) => void
}

function formatFactor(factor: number): string {
  // 0.5, 1, 3 -> "0.5x", "1x", "3x" (trim trailing zeros except one decimal)
  return `${Number(factor.toFixed(2))}x`
}

export function LensGearSelector({
  gears,
  activeGear,
  onSelectGear,
}: Props): React.ReactElement | null {
  if (gears.length < 2) return null

  return (
    <View style={styles.container}>
      {gears.map((gear) => {
        const isActive = activeGear?.id === gear.id
        return (
          <Pressable
            key={gear.id}
            accessibilityRole="button"
            accessibilityState={{ selected: isActive }}
            onPress={() => onSelectGear(gear)}
            style={[styles.button, isActive && styles.activeButton]}
          >
            <Text style={[styles.label, isActive && styles.activeLabel]}>
              {formatFactor(gear.displayFactor)}
            </Text>
          </Pressable>
        )
      })}
    </View>
  )
}

const styles = StyleSheet.create({
  container: {
    flexDirection: 'row',
    alignSelf: 'center',
    gap: 10,
    backgroundColor: 'rgba(0, 0, 0, 0.35)',
    borderRadius: 9999,
    padding: 6,
  },
  button: {
    minWidth: 52,
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderRadius: 9999,
    alignItems: 'center',
    justifyContent: 'center',
  },
  activeButton: {
    backgroundColor: 'rgba(255, 255, 255, 0.9)',
  },
  label: {
    color: 'white',
    fontWeight: '600',
    fontSize: 15,
  },
  activeLabel: {
    color: 'black',
  },
})
