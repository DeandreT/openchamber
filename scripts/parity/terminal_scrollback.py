"""Check real viewport pixels while one fixture terminal scrolls."""

import math
import os

import png
from terminal_scrollback_child import INK, MARKERS
from terminal_tabs import eventually, fixture_terminal_sessions


EXPECTED_MARKER = {"draft": "draft", "overwrite": "early", "tail": "tail",
                   "history": "early", "returned": "tail"}


def pixel_grid(image, box, scale):
    if not math.isfinite(scale) or scale <= 0:
        return None
    if not isinstance(box, list) or len(box) != 4 or not all(isinstance(n, (int, float)) and math.isfinite(n) for n in box):
        return None
    x, y, width, height = (round(n * scale) for n in box)
    if 0 <= x < x + width <= image.width and 0 <= y < y + height <= image.height:
        return x, y, width, height
    return None


def visible_markers(image, box, scale):
    """Find marked rows even at a different scroll offset and require visible ink."""
    grid = pixel_grid(image, box, scale)
    if grid is None:
        return None
    x, y, width, height = grid
    colors = {bytes((*rgb, 255)): name for name, (rgb, _, _) in MARKERS.items()}
    # All marker lines start at column one and use fewer than 40 cells.
    limit = min(width, round(520 * scale))
    found = {}
    for row in range(y, y + height):
        start = (row * image.width + x) * 4
        pixels = image.rgba[start:start + limit * 4]
        for column in range(0, len(pixels), 4):
            name = colors.get(bytes(pixels[column:column + 4]))
            if name is not None:
                bounds = found.setdefault(name, [x + column // 4, row, x + column // 4, row])
                bounds[0] = min(bounds[0], x + column // 4)
                bounds[2] = max(bounds[2], x + column // 4)
                bounds[3] = row
    observations = {}
    for name, (left, top, right, bottom) in found.items():
        ink = 0
        for row in range(top, bottom + 1):
            offset = (row * image.width + left) * 4
            span = image.rgba[offset:offset + (right - left + 1) * 4]
            ink += sum(all(abs(span[i + channel] - value) <= 12 for channel, value in enumerate(INK))
                       for i in range(0, len(span), 4))
        observations[name] = {"rect": [left - x, top - y, right - left + 1, bottom - top + 1], "ink": ink}
    return observations


def matches_viewport(observed, marker, scale):
    if observed is None or set(observed) != {marker}:
        return False
    line = observed[marker]
    _, _, width, height = line["rect"]
    return width >= 80 * scale and height >= 6 * scale and line["ink"] >= 20 * scale**2


def draft_reference(image, box, rect, scale):
    """Save the complete draft band's bounds and its adjacent blank background."""
    grid = pixel_grid(image, box, scale)
    if grid is None:
        return None
    x, y, width, height = grid
    left, top, band_width, rows = rect
    reference = left + band_width + 1
    if not (0 < left and 0 < top and top + rows < height and reference < min(width, round(520 * scale))):
        return None
    background = image.pixel(x + reference, y + top - 1)
    if any(image.pixel(x + reference, y + row) != background for row in range(top, top + rows + 1)):
        return None
    return {"rect": rect, "gridSize": (width, height), "background": background}


def edge_coverage(color, background, accent):
    """Measure a pixel on the replacement's fractional edge."""
    if color == background:
        return 0
    changes = [accent[i] - background[i] for i in range(3)]
    channel = max(range(3), key=lambda i: abs(changes[i]))
    if not changes[channel] or color[3] != background[3]:
        return None
    coverage = (color[channel] - background[channel]) / changes[channel]
    if 0 < coverage < 1 and all(
        abs(color[i] - (background[i] + coverage * changes[i])) <= 2 for i in range(3)
    ):
        return coverage
    return None


def erased_suffix(image, box, rect, draft, scale):
    """Require background in every former suffix cell, including its edges."""
    grid = pixel_grid(image, box, scale)
    if grid is None or draft is None or draft["gridSize"] != grid[2:]:
        return None
    x, y, width, height = grid
    left, top, replacement_width, rows = rect
    old_left, old_top, draft_width, old_rows = draft["rect"]
    if (left, top, rows) != (old_left, old_top, old_rows):
        return None
    # A clipped band cannot stand in for the two known cell spans.
    ratio = MARKERS["draft"][2] / MARKERS["early"][2]
    if abs(replacement_width - draft_width / ratio) > 2:
        return None
    # Include the fractional edges of the draft row. Also allow for the
    # replacement's fractional column when projecting the full draft span.
    start = left + replacement_width
    end = left + max(draft_width + 1, math.ceil((replacement_width + 1) * ratio))
    if not (0 <= start < end < width and 0 < top and top + rows < height):
        return None
    background = draft["background"]
    accent = MARKERS["early"][0]
    # A fractional replacement edge can blend with the background in one
    # pixel column. It must be uniform across the row, with no glyph ink.
    edge_color = image.pixel(x + start, y + top)
    coverage = edge_coverage(edge_color, background, accent)
    if coverage is None:
        return None
    for row in range(top - 1, top + rows + 1):
        edge_pixel = image.pixel(x + start, y + row)
        if top <= row < top + rows:
            if edge_pixel != edge_color:
                return None
        else:
            corner_coverage = edge_coverage(edge_pixel, background, accent)
            if corner_coverage is None or corner_coverage > coverage:
                return None
        if any(image.pixel(x + column, y + row) != background for column in range(start + 1, end)):
            return None
    return [start, top - 1, end - start, rows + 2]


class TerminalScrollback:
    def __init__(self, client, kind, project, grid, scale):
        self.client = client
        self.kind = kind
        self.project = project
        self.grid = grid
        self.scale = scale
        self.session = None
        self.draft = None

    def sessions(self):
        return fixture_terminal_sessions(self.client, self.project)

    def require_original(self):
        if self.sessions() != {self.session}:
            raise ValueError("the original fixture terminal is no longer the only running terminal")

    def send(self, line):
        self.require_original()
        if self.kind == "electron":
            focused = {"expression": "document.activeElement?.matches('[data-terminal-owner=\"main\"] textarea.oc-terminal-input')"}
        else:
            focused = {"focused": "terminal-surface"}
        if not self.client.wait_for(focused, 8):
            raise RuntimeError("the fixture terminal did not hold input focus")
        self.client.type_terminal_line(line)

    def capture(self, phase, path):
        expected = EXPECTED_MARKER[phase]
        if phase == "draft":
            self.session, = eventually(self.sessions, lambda ids: len(ids) == 1, "expected one fixture terminal")
            python = "python" if os.name == "nt" else "python3"
            self.send(f"{python} -I terminal_scrollback_child.py")
        elif phase == "overwrite":
            self.send("replace")
        elif phase == "tail":
            self.send("more")
        else:
            self.require_original()
        direction = {"history": "up", "returned": "down"}.get(phase)
        if direction:
            self.client.scroll_terminal(self.grid, direction)
        observed = None

        def sample():
            nonlocal observed
            boxes = self.client.targets({"terminal-grid": self.grid})
            box = boxes["terminal-grid"]
            if box is not None and min(box[2:]) > 0:
                self.client.screenshot(path)
                image = png.read(path)
                observed = visible_markers(image, box, self.scale)
                if matches_viewport(observed, expected, self.scale):
                    line = observed[expected]
                    if phase == "draft":
                        self.draft = draft_reference(image, box, line["rect"], self.scale)
                        if self.draft is None:
                            return None
                    if phase == "overwrite":
                        suffix = erased_suffix(image, box, line["rect"], self.draft, self.scale)
                        if suffix is None:
                            return None
                        line["blankSuffix"] = suffix
                    return boxes
                if direction:
                    self.client.scroll_terminal(self.grid, direction)
            return None

        try:
            boxes = eventually(sample, bool, f"{phase}: no viewport match", timeout=35 if direction else 20)
        except TimeoutError as error:
            suffix = " and the original suffix visibly blank" if phase == "overwrite" else ""
            raise TimeoutError(f"{phase}: expected only {expected}{suffix}, observed {observed}") from error
        self.require_original()
        return boxes, {"terminal": self.session, "marker": expected, **observed[expected]}
