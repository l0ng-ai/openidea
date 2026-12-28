/**
 * The values of the Table Color Mapping settings (IDEA's table heatmap, `database.*`), shared by the
 * settings model and the data grid. Each list is checked against the type the bindings generate from
 * `ide-core`'s enum.
 */
import type { TableColorMapping, TableColorMappingScope } from "@/bindings";

/**
 * `sequential` is one colour, strongest at the lowest value and faint at the highest; `diverging` is two
 * colours, each strongest at its end of the range and gone at the middle.
 */
export const COLOR_MAPPINGS = ["off", "sequential", "diverging"] as const satisfies readonly TableColorMapping[];
export type ColorMapping = (typeof COLOR_MAPPINGS)[number];

/** The range a value is placed in: its own column's, or all numeric columns' of the table. */
export const COLOR_MAPPING_SCOPES = ["column", "table"] as const satisfies readonly TableColorMappingScope[];
export type ColorMappingScope = (typeof COLOR_MAPPING_SCOPES)[number];

/**
 * IDEA's defaults (`TableHeatmapColorLayer`): no mapping until one is picked, the whole table as the
 * range, boolean columns shaded. `ide-core`'s `DatabaseSettings` holds the same three.
 */
export const DEFAULT_COLOR_MAPPING: ColorMapping = "off";
export const DEFAULT_COLOR_MAPPING_SCOPE: ColorMappingScope = "table";
export const DEFAULT_COLOR_BOOLEAN_COLUMNS = true;
