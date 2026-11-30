"""Flow analysis of one mosaic for the nationwide run: which basin is what, which is complete.

Every basin (pyflwdir label) gets a class from its pit (outlet) cell:

- ``SYSTEM``: drains to the sea (d8 = 0) with upstream area >= the system threshold; also a
  basin cut by the mosaic edge whose edge cell already has such an area.
- ``SMALL``: any other basin draining to the sea (or cut by the edge).
- ``DEP``: an inland depression (d8 = 255), unless it joins a sea-draining basin, in which case
  it takes that basin's class.

A unit is *incomplete* when it touches a border of the mosaic that faces an available tile
which is not loaded (``raster.open_edges``): it may continue there, so the caller adds tiles.
"""

from dataclasses import dataclass
from pathlib import Path

import numpy as np
import pyflwdir
from affine import Affine
from scipy import ndimage

from .build import _Basin
from .components import EIGHT, label_land
from .depressions import DepressionInfo, Spill, dep_links
from .raster import SEA, cell_area_km2, open_edges, read_mosaic, tile_slices

SYSTEM, SMALL, DEP = 1, 2, 3


@dataclass
class CCItem:
    """A connected unit (coast group or island) on the mosaic."""

    slc: tuple[slice, slice]
    #: Reference cell: the largest-upa river mouth of the unit (None if it has no pit).
    ref: tuple[int, int] | None
    incomplete: bool


class Analysis:
    def __init__(
        self,
        raw_dir: Path,
        tiles: tuple[str, ...],
        available: set[str],
        deps: list[DepressionInfo],
        system_min_km2: float,
    ):
        self.tiles, self.available = tiles, available
        d8, self.transform = read_mosaic(raw_dir, "dir", tiles)
        upa, _ = read_mosaic(raw_dir, "upa", tiles)
        self.d8 = d8.astype("uint8")
        self.upa = upa
        flw = pyflwdir.from_array(self.d8, ftype="d8", transform=self.transform, latlon=True)
        self.labels = flw.basins()
        pits = np.asarray(flw.idxs_pit)
        del flw
        self.pr, self.pc = np.divmod(pits, self.d8.shape[1])
        self.pd8 = self.d8[self.pr, self.pc]
        self.pupa = np.nan_to_num(upa[self.pr, self.pc], nan=0.0)
        # Class by label (index 0 = no basin).
        self.cls = np.zeros(len(pits) + 1, dtype=np.uint8)
        self.cls[1:] = np.where(
            self.pd8 == 255, DEP, np.where(self.pupa >= system_min_km2, SYSTEM, SMALL)
        )
        self.links = dep_links(deps, self.labels, self.transform)
        for s in self.links:
            self.cls[s.pit] = self.cls[s.target]
        self._open_edge: np.ndarray | None = None
        self._objects: list | None = None

    # -- geometry of the mosaic ---------------------------------------------------------

    def window(self, tile: str) -> tuple[slice, slice]:
        return tile_slices(tile, self.transform)

    def _pit_in(self, window: tuple[slice, slice]) -> np.ndarray:
        rs, cs = window
        return (
            (self.pr >= rs.start)
            & (self.pr < rs.stop)
            & (self.pc >= cs.start)
            & (self.pc < cs.stop)
        )

    def land_km2(self, tile: str) -> float:
        """Land area of ``tile`` itself (cells that are not sea)."""
        rs, cs = self.window(tile)
        land = self.d8[rs, cs] != SEA
        tr = self.transform @ Affine.translation(cs.start, rs.start)
        return float(cell_area_km2(land.shape, tr)[land].sum())

    @property
    def open_edge(self) -> np.ndarray:
        if self._open_edge is None:
            self._open_edge = open_edges(self.d8.shape, self.transform, self.tiles, self.available)
        return self._open_edge

    def edge_labels(self) -> set[int]:
        """Basins touching an open edge of the mosaic."""
        return set(np.unique(self.labels[self.open_edge]).tolist()) - {0}

    # -- basins -------------------------------------------------------------------------

    def system_labels(self, tile: str) -> list[int]:
        """Sea-draining system basins whose mouth lies in ``tile``."""
        sel = (self.cls[1:] == SYSTEM) & (self.pd8 == 0) & self._pit_in(self.window(tile))
        return (np.nonzero(sel)[0] + 1).tolist()

    def depression_labels(self, tile: str) -> list[int]:
        """Depressions that did not join a basin, with their pit in ``tile``."""
        sel = (self.cls[1:] == DEP) & self._pit_in(self.window(tile))
        return (np.nonzero(sel)[0] + 1).tolist()

    def pit_cell(self, label: int) -> tuple[int, int]:
        return int(self.pr[label - 1]), int(self.pc[label - 1])

    def joined_into(self, label: int) -> list[Spill]:
        return [s for s in self.links if s.target == label]

    def crop_basin(self, label: int, joined: list[Spill]) -> _Basin:
        """The basin (+ joined depressions) on its own bounding box."""
        if self._objects is None:
            self._objects = ndimage.find_objects(self.labels.view("int32"))
        boxes = [self._objects[k - 1] for k in (label, *(s.pit for s in joined))]
        r0, r1 = min(b[0].start for b in boxes), max(b[0].stop for b in boxes)
        c0, c1 = min(b[1].start for b in boxes), max(b[1].stop for b in boxes)
        sl = (slice(r0, r1), slice(c0, c1))
        labels = self.labels[sl]
        mask = np.isin(labels, [label, *(s.pit for s in joined)])
        shifted = [
            Spill(s.pit, s.target, s.row - r0, s.col - c0, s.height, s.in_row, s.in_col)
            for s in joined
        ]
        return _Basin(
            self.tiles,
            self.d8[sl],
            self.upa[sl],
            self.transform @ Affine.translation(c0, r0),
            labels,
            label,
            shifted,
            mask,
        )

    # -- connected units: coast groups and islands --------------------------------------

    def flag_raster(self, flags: dict[str, np.ndarray]) -> np.ndarray:
        """True on cells whose land component contains a system (see components.py)."""
        out = np.zeros(self.d8.shape, dtype=bool)
        for t in self.tiles:
            rs, cs = self.window(t)
            lab, _ = label_land(self.d8[rs, cs])
            out[rs, cs] = flags[t][lab]
        return out

    def small_mask(self, flag: np.ndarray) -> np.ndarray:
        """Cells of small sea-draining basins on a land component that has a system."""
        return (self.cls[self.labels] == SMALL) & flag

    def island_mask(self, flag: np.ndarray) -> np.ndarray:
        """Land cells of components without a system, minus the depressions of their own."""
        mask = (self.d8 != SEA) & ~flag
        closed = np.zeros(len(self.cls), dtype=bool)
        closed[self.cls == DEP] = True
        if closed.any():
            mask &= ~closed[self.labels]
        return mask

    def connected_units(self, mask: np.ndarray) -> tuple[np.ndarray, dict[int, CCItem]]:
        """8-connected components of ``mask`` with their reference cell and completeness."""
        cc, _ = ndimage.label(mask, structure=EIGHT)
        objects = ndimage.find_objects(cc)
        at_pit = cc[self.pr, self.pc]
        sel = np.nonzero(at_pit > 0)[0]
        # Per component: real river mouths first, then largest upstream area, then the
        # northernmost / westernmost cell, so every mosaic agrees on the reference cell.
        order = sel[
            np.lexsort(
                (self.pc[sel], self.pr[sel], -self.pupa[sel], self.pd8[sel] != 0, at_pit[sel])
            )
        ]
        ids, first = np.unique(at_pit[order], return_index=True)
        ref = {
            int(i): (int(self.pr[order[k]]), int(self.pc[order[k]]))
            for i, k in zip(ids, first, strict=True)
        }
        open_ids = set(np.unique(cc[self.open_edge]).tolist())
        items = {
            i + 1: CCItem(slc, ref.get(i + 1), (i + 1) in open_ids)
            for i, slc in enumerate(objects)
            if slc is not None
        }
        return cc, items

    def split_seeds(
        self, mask: np.ndarray, cc: np.ndarray, items: dict[int, CCItem], tile: str
    ) -> list[tuple[int, int]]:
        """Pits in ``tile`` that may start a unit the mosaic hides inside a bigger component.

        A basin cut by the mosaic edge is classed from the upa at its edge cell, so a big river
        can look SMALL here and glue unrelated coast groups into one incomplete component
        (whose single reference cell may lie in another tile). Without the cut basins, the
        component falls into pieces that are each part of one real group: one seed per piece
        (its best pit in ``tile``) lets a growing mosaic find the group's real reference.
        """
        glued = np.zeros(len(self.cls), dtype=bool)
        cut = np.fromiter(self.edge_labels(), dtype=np.int64)
        glued[cut[~np.isin(self.pd8[cut - 1], (0, 255))]] = True
        pieces, _ = ndimage.label(mask & ~glued[self.labels], structure=EIGHT)
        piece = pieces[self.pr, self.pc]
        open_ids = [i for i, it in items.items() if it.incomplete]
        sel = np.nonzero(
            self._pit_in(self.window(tile)) & (piece > 0) & np.isin(cc[self.pr, self.pc], open_ids)
        )[0]
        order = sel[
            np.lexsort(
                (self.pc[sel], self.pr[sel], -self.pupa[sel], self.pd8[sel] != 0, piece[sel])
            )
        ]
        _, first = np.unique(piece[order], return_index=True)
        return [(int(self.pr[order[k]]), int(self.pc[order[k]])) for k in first]
