"""Cut test/fixtures/watersheds-sample.parquet out of the released watersheds.parquet.

The rows are copied unchanged (real IDs, geometry and area_km2), split into row
groups the way the release is (bbox covering column, ZSTD, statistics), so the
reader is tested on the same layout without the network:

- row group 0: two units outside 相模川 whose row-group bbox still contains
  相模川's outlet (the reader must look inside and skip them)
- row group 1: 相模川 (830307) and its level-2 units
- row group 2: a few units far away (北海道), never a candidate

Run from pkgs/generate-watershed-polygon (it has pyarrow):

    gh release download watersheds-japan-v0-2026-12-01 -p watersheds.parquet -D <dir>
    uv run python ../catalog-factory/test/fixtures/make_fixture.py <dir>/watersheds.parquet
"""

import sys
from pathlib import Path

import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq

OUT = Path(__file__).with_name("watersheds-sample.parquet")
SAGAMI = "830307"
OUTLET = (139.369028, 35.315972)


def main(src: str) -> None:
    f = pq.ParquetFile(src)
    table = f.read()
    ids = table["watershed_id"]
    level = table["level"]
    sagami = pc.or_(
        pc.equal(ids, SAGAMI),
        pc.and_(pc.starts_with(ids, f"{SAGAMI}-"), pc.equal(level, 2)),
    )
    # Two small units on either side of the outlet, outside 相模川: together
    # their bboxes widen row group 0 to contain the outlet.
    near = pc.is_in(ids, pa.array(["140015-1", "140014-1"]))
    far = pc.and_(pc.starts_with(ids, "01"), pc.less(table["area_km2"], 5))
    groups = [
        table.filter(near),
        table.filter(sagami),
        table.filter(far).slice(0, 3),
    ]
    x, y = OUTLET
    near_t = groups[0]
    nx0 = min(pc.struct_field(near_t["bbox"], "xmin").to_pylist())
    nx1 = max(pc.struct_field(near_t["bbox"], "xmax").to_pylist())
    ny0 = min(pc.struct_field(near_t["bbox"], "ymin").to_pylist())
    ny1 = max(pc.struct_field(near_t["bbox"], "ymax").to_pylist())
    assert nx0 <= x <= nx1 and ny0 <= y <= ny1, "row group 0 must contain the outlet"

    # The file key-value metadata (geo, credit, licence, ...), not only the Arrow schema's.
    schema = table.schema.with_metadata(f.metadata.metadata)
    with pq.ParquetWriter(OUT, schema, compression="zstd") as w:
        for g in groups:
            assert g.num_rows > 0
            w.write_table(pa.Table.from_batches(g.to_batches(), schema))
    print(OUT, [g.num_rows for g in groups], OUT.stat().st_size)


if __name__ == "__main__":
    main(sys.argv[1])
