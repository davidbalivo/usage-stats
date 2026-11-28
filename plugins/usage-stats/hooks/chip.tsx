import type { ClientModule } from 'claude-code'

import type { ChipProps } from '../types'

/** What the icon posts when pressed, as the hooks module checks it. */
const OPEN = 'open'

/**
 * Three thin bars, short, tall and middling, standing on one line and centred
 * in the region (5 columns by 3 rows). The desktop draws parts of a cell.
 * Their `x` is nudged a quarter column right of the arithmetic centre: so they
 * measured centred in the hover square on the desktop app.
 */
const BARS = [
  { x: 2.14, height: 0.4 },
  { x: 2.64, height: 0.85 },
  { x: 3.14, height: 0.62 },
]
const BAR_WIDTH = 0.24
const BASELINE = 1.08

/**
 * The hover square, as the message box's microphone draws its own but snug
 * around the bars: a faint grey over whatever lies behind (light or dark
 * theme), its corners rounded by the `round` border. Placed by its top-left
 * corner and size, in cells (a column is about 8 px, a row about 15): with
 * `right` and `bottom` the desktop drew it about 10 px too wide and too tall,
 * off the bars' centre. Measured on the desktop app.
 */
const SQUARE = { left: 1.25, top: 0.9, width: 1.75, height: 1.26 }
const HOVER_FILL = '#80808033'

type ChipState = { isHover: boolean }

// The icon beside the message box: a press opens or closes the Usage pane.
// A cell beside the prompt takes no `hover`, so the module lights itself: on
// the first move over it as well as on `enter`, whichever the surface sends first.
const Chip: ClientModule<ChipProps, ChipState> = (props, surface) => {
  const isHover = surface.state?.isHover ?? false
  surface.onPointer(p => {
    if ((p.type === 'enter' || p.type === 'move') && !isHover) surface.setState({ isHover: true })
    if (p.type === 'leave' && isHover) surface.setState({ isHover: false })
    if (p.type === 'down' && p.button === 'left') surface.post(OPEN)
  })
  const { Box, Text } = surface.elements
  const color = isHover ? 'text' : 'inactive'
  if (props.isText) return <Text color={color}>▂▄▆</Text>
  return (
    <Box width="100%" height="100%">
      {isHover ? (
        <Box
          position="absolute"
          left={SQUARE.left}
          top={SQUARE.top}
          width={SQUARE.width}
          height={SQUARE.height}
          backgroundColor={HOVER_FILL}
          borderStyle="round"
          borderColor={HOVER_FILL}
        />
      ) : null}
      {BARS.map(b => (
        <Box
          key={String(b.x)}
          position="absolute"
          left={b.x}
          width={BAR_WIDTH}
          bottom={BASELINE}
          height={b.height}
          backgroundColor={color}
        />
      ))}
    </Box>
  )
}

export default Chip
