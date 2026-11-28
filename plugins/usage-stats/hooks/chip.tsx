import type { ClientModule } from 'claude-code'

import type { ChipProps } from '../types'

/** What the icon posts when pressed, as the hooks module checks it. */
const OPEN = 'open'

/**
 * A desktop cell in pixels, measured on the desktop app (bars 0.5 columns
 * apart drew 8 px apart; a bar 0.85 rows tall drew 13 px).
 */
const COL_PX = 8
const ROW_PX = 15.25

/**
 * Three thin bars, short, tall and middling, standing on one line. Sizes in
 * pixels; the group is centred on the region's centre.
 */
const BAR_WIDTH_PX = 2
const BAR_STEP_PX = 4
const BAR_HEIGHTS_PX = [6, 13, 9.5]
const BARS_WIDTH_PX = BAR_STEP_PX * (BAR_HEIGHTS_PX.length - 1) + BAR_WIDTH_PX
const BARS_HEIGHT_PX = Math.max(...BAR_HEIGHTS_PX)

/**
 * The hover square, centred on the region's centre, a faint grey over light or
 * dark themes: 20 px, or as wide as the hooks module says in a short gutter,
 * never shorter than the bars and 2 px above and below. A Box with a border
 * draws at least 24 px on the desktop, too big here, so the square is plain
 * fills: one strip per pixel row in each rounded corner, one for the rest, none
 * overlapping (the fill is translucent).
 */
const SQUARE_PX = 20
const RADIUS_PX = 4
const HOVER_FILL = '#80808033'

type Strip = { top: number; height: number; inset: number }

/** A rounded square's strips, top to bottom, in pixels from its top-left corner. */
const stripsOf = (height: number): Strip[] => {
  const corner: Strip[] = []
  for (let i = 0; i < RADIUS_PX; i++) {
    const dy = RADIUS_PX - i - 0.5
    const inset = Math.round((RADIUS_PX - Math.sqrt(RADIUS_PX ** 2 - dy ** 2)) * 2) / 2
    if (inset > 0) corner.push({ top: i, height: 1, inset })
  }
  const body = { top: corner.length, height: height - 2 * corner.length, inset: 0 }
  const foot = corner.map(s => ({ ...s, top: height - 1 - s.top })).reverse()
  return [...corner, body, ...foot]
}

type ChipState = { isHover: boolean }

// The icon beside the message box: a press on its square opens or closes the
// Usage pane. A cell beside the prompt takes no `hover`, so the module lights
// itself: on a move over the square (the desktop reports the pointer within a
// cell) or, where no fine position comes, on any move or `enter` in the region.
const Chip: ClientModule<ChipProps, ChipState> = (props, surface) => {
  const isHover = surface.state?.isHover ?? false
  const centerX = (surface.columns / 2) * COL_PX
  const centerY = (surface.rows / 2) * ROW_PX
  const squareWidth = props.squarePx ?? SQUARE_PX
  const squareHeight = Math.max(squareWidth, BARS_HEIGHT_PX + 4)
  const squareLeft = centerX - squareWidth / 2
  const squareTop = centerY - squareHeight / 2
  const isOnSquare = (p: { x: number; y: number; fine?: { x: number; y: number } }): boolean => {
    if (p.fine === undefined) return true
    const x = p.fine.x * COL_PX - squareLeft
    const y = p.fine.y * ROW_PX - squareTop
    return x >= 0 && x < squareWidth && y >= 0 && y < squareHeight
  }
  surface.onPointer(p => {
    if (p.type === 'leave') {
      if (isHover) surface.setState({ isHover: false })
      return
    }
    const isOn = p.type === 'enter' ? p.fine === undefined : isOnSquare(p)
    if ((p.type === 'enter' || p.type === 'move') && isOn !== isHover) surface.setState({ isHover: isOn })
    if (p.type === 'down' && p.button === 'left' && isOnSquare(p)) surface.post(OPEN)
  })
  const { Box, Text } = surface.elements
  const color = isHover ? 'text' : 'inactive'
  if (props.isText) return <Text color={color}>▂▄▆</Text>
  const barsLeft = centerX - BARS_WIDTH_PX / 2
  const barsBottom = centerY + BARS_HEIGHT_PX / 2
  return (
    <Box width="100%" height="100%">
      {isHover
        ? stripsOf(squareHeight).map(s => (
            <Box
              key={`s${s.top}`}
              position="absolute"
              left={(squareLeft + s.inset) / COL_PX}
              top={(squareTop + s.top) / ROW_PX}
              width={(squareWidth - 2 * s.inset) / COL_PX}
              height={s.height / ROW_PX}
              backgroundColor={HOVER_FILL}
            />
          ))
        : null}
      {BAR_HEIGHTS_PX.map((height, i) => (
        <Box
          key={`b${i}`}
          position="absolute"
          left={(barsLeft + i * BAR_STEP_PX) / COL_PX}
          top={(barsBottom - height) / ROW_PX}
          width={BAR_WIDTH_PX / COL_PX}
          height={height / ROW_PX}
          backgroundColor={color}
        />
      ))}
    </Box>
  )
}

export default Chip
