import type { FeatureCollection } from "geojson";
import {
  addProtocol,
  type DataDrivenPropertyValueSpecification,
  type GeoJSONSource,
  LngLatBounds,
  type LngLatBoundsLike,
  type MapMouseEvent,
  Map as MlMap,
  NavigationControl,
  Popup,
  ScaleControl,
  type StyleSpecification,
  setWorkerUrl,
} from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
// maplibre-gl loads its worker from next to its own file, which a bundled build
// does not emit; without this, a deployed map stays blank (no tiles, no layers).
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?url";
import { PMTiles, Protocol } from "pmtiles";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  attributionFor,
  colorExpression,
  decorate,
  defaultLevel,
  displayProps,
  levelView,
} from "./decorate";
import { LAYER_INDEX, layerPath } from "./layerUrls";
import { isPmtiles, pmtilesInfo } from "./pmtiles";
import { hasCamera, parseViewParams } from "./viewParams";

setWorkerUrl(workerUrl);
const REPO_URL = "https://github.com/yu23ki14/ryuiki-opendata";
const pmtilesProtocol = new Protocol();
addProtocol("pmtiles", pmtilesProtocol.tile);

type Layer = {
  id: string;
  visible: boolean;
  /** Distinct `level` values, ascending; empty when the layer has none. */
  levels: number[];
  /** PMTiles: levels shown only from some zoom on → that zoom. */
  levelFromZoom?: Record<number, number>;
  /** Shown next to the name (feature count, zoom range). */
  note: string;
};

const params = parseViewParams(window.location.search);
/** A camera in the URL hash wins over fitting to the loaded layers. */
const keepCamera = hasCamera(window.location.hash);

const MAPTILER_KEY = import.meta.env.VITE_MAPTILER_KEY;

/** Local fallback when no MapTiler key is set; Vercel builds require the key (vite.config.ts). */
const OSM_STYLE: StyleSpecification = {
  version: 8,
  sources: {
    osm: {
      type: "raster",
      tiles: ["https://tile.openstreetmap.org/{z}/{x}/{y}.png"],
      tileSize: 256,
      maxzoom: 19,
      attribution: "© OpenStreetMap contributors",
    },
  },
  layers: [{ id: "osm", type: "raster", source: "osm" }],
};

/** MapTiler's style carries its own attribution (© MapTiler © OpenStreetMap contributors). */
const BASE_STYLE: StyleSpecification | string = MAPTILER_KEY
  ? `https://api.maptiler.com/maps/streets-v2/style.json?key=${encodeURIComponent(MAPTILER_KEY)}`
  : OSM_STYLE;

const srcId = (id: string) => `src:${id}`;

function isFeatureCollection(v: unknown): v is FeatureCollection {
  return (
    typeof v === "object" &&
    v !== null &&
    (v as { type?: unknown }).type === "FeatureCollection" &&
    Array.isArray((v as { features?: unknown }).features)
  );
}

function bounds(fc: FeatureCollection): LngLatBoundsLike | null {
  const b = new LngLatBounds();
  const visit = (c: unknown): void => {
    if (Array.isArray(c) && typeof c[0] === "number")
      b.extend(c as [number, number]);
    else if (Array.isArray(c)) c.forEach(visit);
  };
  for (const f of fc.features)
    if (f.geometry && "coordinates" in f.geometry)
      visit(f.geometry.coordinates);
  return b.isEmpty() ? null : b;
}

/** The fill and outline layers every source gets; levelView filters them later. */
function addStyleLayers(
  map: MlMap,
  id: string,
  fillColor: DataDrivenPropertyValueSpecification<string>,
  sourceLayer?: string,
) {
  const common = {
    source: srcId(id),
    ...(sourceLayer ? { "source-layer": sourceLayer } : {}),
  };
  map.addLayer({
    id: `fill:${id}`,
    type: "fill",
    ...common,
    paint: { "fill-color": fillColor, "fill-opacity": 0.35 },
  });
  map.addLayer({
    id: `line:${id}`,
    type: "line",
    ...common,
    paint: { "line-color": "#1f2937", "line-width": 1 },
  });
  // Point features (e.g. biodiversity occurrences) need a circle layer; fill
  // and line layers draw nothing for them.
  map.addLayer({
    id: `point:${id}`,
    type: "circle",
    ...common,
    filter: ["==", ["geometry-type"], "Point"],
    paint: {
      "circle-color": fillColor,
      "circle-radius": 5,
      "circle-stroke-color": "#ffffff",
      "circle-stroke-width": 1.5,
    },
  });
}

/** Layer ids that open a popup on click. */
const CLICKABLE = ["point:", "fill:"];

/** Popup body built with DOM nodes so property values are never parsed as HTML. */
function propsTable(props: Record<string, unknown>): HTMLTableElement {
  const table = document.createElement("table");
  for (const [k, v] of displayProps(props)) {
    const tr = table.insertRow();
    const th = document.createElement("th");
    th.textContent = k;
    tr.append(th);
    tr.insertCell().textContent = v;
  }
  return table;
}

export function App() {
  const container = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MlMap | null>(null);
  const [layers, setLayers] = useState<Layer[]>([]);
  /** null = not chosen yet, so the default level is shown. */
  const [chosenLevel, setLevel] = useState<number | null>(params.level);
  const [errors, setErrors] = useState<string[]>([]);
  const addError = useCallback(
    (msg: string) => setErrors((es) => [...es, msg]),
    [],
  );

  const addLayer = useCallback((id: string, fc: unknown) => {
    const map = mapRef.current;
    if (!map) return;
    if (!isFeatureCollection(fc))
      throw new Error("FeatureCollection ではありません");
    const dec = decorate(fc);
    const existing = map.getSource(srcId(id)) as GeoJSONSource | undefined;
    const attribution = attributionFor(fc);
    if (existing && existing.attribution === attribution)
      existing.setData(dec.data);
    else {
      // Attribution is fixed at addSource, so a reload with a new credit rebuilds the source.
      if (existing) {
        map.removeLayer(`fill:${id}`);
        map.removeLayer(`line:${id}`);
        map.removeLayer(`point:${id}`);
        map.removeSource(srcId(id));
      }
      map.addSource(srcId(id), {
        type: "geojson",
        data: dec.data,
        attribution,
      });
      addStyleLayers(map, id, ["get", "_color"]);
    }
    const b = bounds(dec.data);
    if (b && !keepCamera) map.fitBounds(b, { padding: 40, duration: 0 });
    setLayers((ls) => [
      ...ls.filter((l) => l.id !== id),
      {
        id,
        visible: true,
        levels: dec.levels,
        note: `${dec.data.features.length} features`,
      },
    ]);
  }, []);

  /** A PMTiles archive at `url`, read by range requests through the pmtiles protocol. */
  const addPmtilesLayer = useCallback(async (id: string, url: string) => {
    const map = mapRef.current;
    if (!map || map.getSource(srcId(id))) return;
    const archive = new PMTiles(url);
    pmtilesProtocol.add(archive);
    const header = await archive.getHeader();
    const info = pmtilesInfo(header, await archive.getMetadata());
    map.addSource(srcId(id), {
      type: "vector",
      url: `pmtiles://${url}`,
      // "" not undefined: MapLibre would otherwise fall back to the archive's own,
      // unescaped `attribution` HTML from the TileJSON.
      attribution: info.attribution ?? "",
    });
    addStyleLayers(map, id, colorExpression(), info.sourceLayer);
    if (!keepCamera) map.fitBounds(info.bounds, { padding: 40, duration: 0 });
    setLayers((ls) => [
      ...ls.filter((l) => l.id !== id),
      {
        id,
        visible: true,
        levels: info.levels,
        levelFromZoom: info.levelFromZoom,
        note: `PMTiles z${header.minZoom}–${header.maxZoom}`,
      },
    ]);
  }, []);

  useEffect(() => {
    if (!container.current) return;
    const map = new MlMap({
      container: container.current,
      style: BASE_STYLE,
      center: [139.2, 35.5],
      zoom: 8,
      hash: true,
    });
    map.addControl(new NavigationControl(), "top-right");
    map.addControl(new ScaleControl(), "bottom-right");
    mapRef.current = map;
    // One handler for all layers, so overlapping layers open one popup.
    const fillsAt = (e: MapMouseEvent) =>
      map
        .queryRenderedFeatures(e.point)
        .filter((f) => CLICKABLE.some((p) => f.layer.id.startsWith(p)));
    map.on("click", (e) => {
      const f = fillsAt(e)[0];
      if (!f) return;
      new Popup()
        .setLngLat(e.lngLat)
        .setDOMContent(propsTable(f.properties ?? {}))
        .addTo(map);
    });
    map.on("mousemove", (e) => {
      map.getCanvas().style.cursor = fillsAt(e).length > 0 ? "pointer" : "";
    });
    map.on("load", async () => {
      let list: { id: string }[];
      try {
        const res = await fetch(`/${LAYER_INDEX}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        list = await res.json();
      } catch (e) {
        addError(`/${LAYER_INDEX}: ${String(e)}`);
        return;
      }
      // Each file on its own: a half-written or invalid file must not hide the rest.
      const wanted = params.layers;
      for (const { id } of list) {
        if (wanted && !wanted.includes(id)) continue;
        try {
          if (isPmtiles(id)) {
            await addPmtilesLayer(
              id,
              new URL(`/${layerPath(id)}`, window.location.href).href,
            );
            continue;
          }
          const res = await fetch(`/${layerPath(id)}`);
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          addLayer(id, await res.json());
        } catch (e) {
          addError(`${id}: ${String(e)}`);
        }
      }
      // Points on top of every polygon layer, whichever loaded last.
      for (const l of map.getStyle().layers)
        if (l.id.startsWith("point:")) map.moveLayer(l.id);
    });
    return () => map.remove();
  }, [addLayer, addPmtilesLayer, addError]);

  const allLevels = [...new Set(layers.flatMap((l) => l.levels))].sort(
    (a, b) => a - b,
  );
  const level = chosenLevel ?? defaultLevel(allLevels);
  // PMTiles drop deeper levels at low zoom (level_minzoom), so say where they appear.
  const levelFrom =
    level === null
      ? undefined
      : layers.find((l) => l.visible && l.levelFromZoom?.[level])
          ?.levelFromZoom?.[level];

  // Visibility and level view: fill the selected level, ancestors as thick lines.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    for (const l of layers) {
      const fill = `fill:${l.id}`;
      const line = `line:${l.id}`;
      if (!map.getLayer(fill) || !map.getLayer(line)) continue;
      const vis = l.visible ? "visible" : "none";
      const view = levelView(level, l.levels.length > 0);
      map.setLayoutProperty(fill, "visibility", vis);
      map.setLayoutProperty(line, "visibility", vis);
      if (map.getLayer(`point:${l.id}`))
        map.setLayoutProperty(`point:${l.id}`, "visibility", vis);
      map.setFilter(fill, view.fill);
      map.setFilter(line, view.line);
      map.setPaintProperty(line, "line-width", view.lineWidth);
    }
  }, [layers, level]);

  // Drop GeoJSON files anywhere on the page.
  useEffect(() => {
    const over = (e: DragEvent) => e.preventDefault();
    const drop = async (e: DragEvent) => {
      e.preventDefault();
      for (const file of Array.from(e.dataTransfer?.files ?? [])) {
        try {
          addLayer(`drop/${file.name}`, JSON.parse(await file.text()));
        } catch (err) {
          addError(`${file.name}: ${String(err)}`);
        }
      }
    };
    window.addEventListener("dragover", over);
    window.addEventListener("drop", drop);
    return () => {
      window.removeEventListener("dragover", over);
      window.removeEventListener("drop", drop);
    };
  }, [addLayer, addError]);

  return (
    <div className="app">
      <aside>
        <h1>流域マップ プレビュー</h1>
        <p className="links">
          <a href={REPO_URL} target="_blank" rel="noopener noreferrer">
            GitHub
          </a>
          {" · "}
          <a
            href={`${REPO_URL}/releases`}
            target="_blank"
            rel="noopener noreferrer"
          >
            データ（リリース）
          </a>
        </p>
        {!MAPTILER_KEY && (
          <p className="hint">
            <code>VITE_MAPTILER_KEY</code> が未設定のため OSM
            タイルを表示しています（ローカル確認用）。
          </p>
        )}
        {layers.length === 0 && import.meta.env.DEV && (
          <p className="hint">
            <code>out/</code> か <code>pkgs/*/out/</code> に *.geojson か
            *.pmtiles を置いて再読み込みしてください。GeoJSON
            はここへドロップしても表示できます。
          </p>
        )}
        <ul>
          {layers.map((l) => (
            <li key={l.id}>
              <label>
                <input
                  type="checkbox"
                  checked={l.visible}
                  onChange={() =>
                    setLayers((ls) =>
                      ls.map((x) =>
                        x.id === l.id ? { ...x, visible: !x.visible } : x,
                      ),
                    )
                  }
                />
                {l.id}
                <span className="count">{l.note}</span>
              </label>
            </li>
          ))}
        </ul>
        {allLevels.length > 0 && (
          <label className="level">
            階層
            <select
              value={level ?? ""}
              onChange={(e) => setLevel(Number(e.target.value))}
            >
              {allLevels.map((lv) => (
                <option key={lv} value={lv}>
                  level {lv}
                </option>
              ))}
            </select>
          </label>
        )}
        {levelFrom !== undefined && (
          <p className="hint">
            PMTiles の level {level} はズーム {levelFrom} 以上で表示されます。
          </p>
        )}
        {errors.map((e) => (
          <p key={e} className="error">
            {e}
          </p>
        ))}
      </aside>
      <div className="map-wrap">
        <div ref={container} className="map" />
        {MAPTILER_KEY && (
          // MapTiler's terms ask for its logo on maps using its tiles.
          <a
            className="maptiler-logo"
            href="https://www.maptiler.com"
            target="_blank"
            rel="noopener"
          >
            <img
              src="https://api.maptiler.com/resources/logo.svg"
              alt="MapTiler logo"
            />
          </a>
        )}
      </div>
    </div>
  );
}
