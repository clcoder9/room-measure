/**
 * Central feature configuration for SpatialMeasure AR.
 * Pure 2D Floor Plan Mode focuses the entire scanning pipeline, UI, and export
 * exclusively on exact 2D floor polygons, wall lengths, perimeter, and area.
 */
export const PURE_2D_FLOORPLAN_MODE = true;

export const ENABLE_CEILING_AND_VOLUME = !PURE_2D_FLOORPLAN_MODE;
export const ENABLE_AUTO_FURNITURE = !PURE_2D_FLOORPLAN_MODE;
export const ENABLE_MANUAL_FURNITURE = !PURE_2D_FLOORPLAN_MODE;
export const ENABLE_AUTO_OPENINGS = !PURE_2D_FLOORPLAN_MODE;
export const ENABLE_MANUAL_OPENINGS = !PURE_2D_FLOORPLAN_MODE;
export const ENABLE_SURFACE_TEXTURES = !PURE_2D_FLOORPLAN_MODE;
export const ENABLE_GLB_EXPORT = !PURE_2D_FLOORPLAN_MODE;
