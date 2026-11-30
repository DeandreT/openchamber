"""Check real viewport pixels while one fixture terminal scrolls."""

import math
import os

import png
from terminal_scrollback_child import INK, MARKERS
from terminal_tabs import eventually, fixture_terminal_sessions


EXPECTED_MARKER = {"draft": "draft", "overwrite": "early", "tail": "tail",
                   "history": "early", "returned": "tail"}


def visible_markers(image, box, scale):
    """Find marked rows even at a different scroll offset and require visible ink."""
    if not isinstance(box, list) or len(box) != 4 or not all(isinstance(n, (int, float)) and math.isfinite(n) for n in box):
        return None
    x, y, width, height = (round(n * scale) for n in box)
    if not (0 <= x < x + width <= image.width and 0 <= y < y + height <= image.height):
        return None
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


class TerminalScrollback:
    def __init__(self, client, kind, project, grid, scale):
        self.client = client
        self.kind = kind
        self.project = project
        self.grid = grid
        self.scale = scale
        self.session = None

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
                observed = visible_markers(png.read(path), box, self.scale)
                if matches_viewport(observed, expected, self.scale):
                    return boxes
                if direction:
                    self.client.scroll_terminal(self.grid, direction)
            return None

        try:
            boxes = eventually(sample, bool, f"{phase}: no viewport match", timeout=35 if direction else 20)
        except TimeoutError as error:
            raise TimeoutError(f"{phase}: expected only {expected}, observed {observed}") from error
        self.require_original()
        return boxes, {"terminal": self.session, "marker": expected, **observed[expected]}
