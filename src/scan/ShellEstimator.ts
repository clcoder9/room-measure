import { ENABLE_CEILING_AND_VOLUME } from '../config/features';
import type {
  DetectedWallSegment,
  ScanStats,
  ShellEstimate,
  WallConfidenceLevel
} from './ScanTypes';
import { FREE_CELL_SIZE, type VoxelCell, VoxelGrid, popcount32 } from './VoxelGrid';

interface WallPeak {
  coord: number;
  perpMin: number;
  perpMax: number;
  spanM: number;
  weight: number;
  voxelCount: number;
  upperWallHits: number;
  baseboardHits: number;
  inlierPasses: number;
  inlierPassMask: number;
}

interface UVWallVoxel {
  u: number;
  v: number;
  y: number;
  nu: number;
  nv: number;
  weight: number;
  viewpointMask: number;
  isBaseboard: boolean;
}

interface DirectedGridEdge {
  to: number;
  dir: number;
}

interface AxisLine {
  coord: number;
  fromPeak: boolean;
  weight: number;
  inlierPasses: number;
  upperHits: number;
  baseboardHits: number;
  perpMin: number;
  perpMax: number;
  side: '+' | '-' | 'bound';
}

const OCC_CELL = FREE_CELL_SIZE; // 0.08 m

export function pointInPolygonXZ(
  x: number,
  z: number,
  poly: [number, number][]
): boolean {
  let inside = false;
  const n = poly.length;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const [xi, zi] = poly[i];
    const [xj, zj] = poly[j];
    const intersects =
      zi > z !== zj > z &&
      x < ((xj - xi) * (z - zi)) / (zj - zi || 1e-9) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

function signedArea2D(pts: [number, number][]): number {
  let sum = 0;
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const [x1, y1] = pts[i];
    const [x2, y2] = pts[(i + 1) % n];
    sum += x1 * y2 - x2 * y1;
  }
  return sum * 0.5;
}

function perimeter2D(pts: [number, number][]): number {
  let p = 0;
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const [x1, y1] = pts[i];
    const [x2, y2] = pts[(i + 1) % n];
    p += Math.hypot(x2 - x1, y2 - y1);
  }
  return p;
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

function mergeCollinearOrtho(pts: [number, number][]): [number, number][] {
  let cur = pts.slice();
  let changed = true;
  while (changed && cur.length >= 3) {
    changed = false;
    const next: [number, number][] = [];
    const n = cur.length;
    for (let i = 0; i < n; i++) {
      const pPrev = cur[(i - 1 + n) % n];
      const pCurr = cur[i];
      const pNext = cur[(i + 1) % n];
      const d1u = pCurr[0] - pPrev[0];
      const d1v = pCurr[1] - pPrev[1];
      const d2u = pNext[0] - pCurr[0];
      const d2v = pNext[1] - pCurr[1];
      const len1 = Math.hypot(d1u, d1v);
      const len2 = Math.hypot(d2u, d2v);
      if (len1 < 1e-4 || len2 < 1e-4) {
        changed = true;
        continue;
      }
      const cross = Math.abs(d1u * d2v - d1v * d2u) / (len1 * len2);
      if (cross < 0.02) {
        changed = true;
        continue;
      }
      next.push(pCurr);
    }
    cur = next;
  }
  return cur;
}

function simplifyOrthogonalLoop(rawPts: [number, number][], minStepM = 0.28): [number, number][] {
  let pts = mergeCollinearOrtho(rawPts.map(([u, v]) => [u, v]));

  for (let iter = 0; iter < 64 && pts.length > 4; iter++) {
    const n = pts.length;
    let shortestIdx = -1;
    let shortestLen = minStepM;

    for (let i = 0; i < n; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % n];
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (len < shortestLen) {
        shortestLen = len;
        shortestIdx = i;
      }
    }

    if (shortestIdx === -1) break;

    const iPrev = (shortestIdx - 1 + n) % n;
    const iA = shortestIdx;
    const iB = (shortestIdx + 1) % n;
    const iNext = (shortestIdx + 2) % n;

    const pPrev = pts[iPrev];
    const pA = pts[iA];
    const pB = pts[iB];
    const pNext = pts[iNext];

    const vPrevX = pA[0] - pPrev[0];
    const vPrevY = pA[1] - pPrev[1];
    const vNextX = pNext[0] - pB[0];
    const vNextY = pNext[1] - pB[1];
    const lenPrev = Math.hypot(vPrevX, vPrevY);
    const lenNext = Math.hypot(vNextX, vNextY);
    const dot = vPrevX * vNextX + vPrevY * vNextY;

    const isEdgeVertical = Math.abs(pB[0] - pA[0]) < Math.abs(pB[1] - pA[1]);
    if (dot < 0) {
      if (pts.length - 2 >= 4) {
        // Align the shorter flanking edge onto the longer edge's perpendicular axis before removing U-turn
        if (lenPrev >= lenNext) {
          if (isEdgeVertical) {
            pNext[1] = pA[1];
          } else {
            pNext[0] = pA[0];
          }
        } else {
          if (isEdgeVertical) {
            pPrev[1] = pB[1];
          } else {
            pPrev[0] = pB[0];
          }
        }
        const filtered = pts.filter((_, idx) => idx !== iA && idx !== iB);
        pts = mergeCollinearOrtho(filtered);
        continue;
      }
    }

    if (lenPrev >= lenNext) {
      if (isEdgeVertical) {
        pB[1] = pA[1];
        pNext[1] = pA[1];
      } else {
        pB[0] = pA[0];
        pNext[0] = pA[0];
      }
    } else {
      if (isEdgeVertical) {
        pA[1] = pB[1];
        pPrev[1] = pB[1];
      } else {
        pA[0] = pB[0];
        pPrev[0] = pB[0];
      }
    }
    pts = mergeCollinearOrtho(pts);
  }

  return mergeCollinearOrtho(pts);
}

function cleanOrthogonalPolygon(rawPts: [number, number][]): [number, number][] {
  let pts = simplifyOrthogonalLoop(rawPts, 0.08);
  for (let iter = 0; iter < 32 && pts.length > 3; iter++) {
    const n = pts.length;
    let removeIdx = -1;
    for (let i = 0; i < n; i++) {
      const prev = pts[(i - 1 + n) % n];
      const curr = pts[i];
      const next = pts[(i + 1) % n];
      const v1x = prev[0] - curr[0];
      const v1y = prev[1] - curr[1];
      const v2x = next[0] - curr[0];
      const v2y = next[1] - curr[1];
      const l1 = Math.hypot(v1x, v1y);
      const l2 = Math.hypot(v2x, v2y);
      if (l1 < 1e-4 || l2 < 1e-4) {
        removeIdx = i;
        break;
      }
      const cos = Math.max(-1, Math.min(1, (v1x * v2x + v1y * v2y) / (l1 * l2)));
      const angleDeg = (Math.acos(cos) * 180) / Math.PI;
      if (Math.abs(180 - angleDeg) <= 8.0 || angleDeg <= 8.0) {
        removeIdx = i;
        break;
      }
    }
    if (removeIdx < 0) break;
    pts.splice(removeIdx, 1);
  }
  return mergeCollinearOrtho(pts);
}

function suppressArtificialSteps(
  rawPts: [number, number][],
  uvVoxels: UVWallVoxel[]
): [number, number][] {
  let pts = cleanOrthogonalPolygon(rawPts);
  if (pts.length <= 4) return pts;

  const scoreWallSupport = (
    a: [number, number],
    b: [number, number]
  ): { voxelCount: number; passes: number; weight: number } => {
    const isVert = Math.abs(b[0] - a[0]) < Math.abs(b[1] - a[1]);
    const coord = isVert ? (a[0] + b[0]) * 0.5 : (a[1] + b[1]) * 0.5;
    const tMin = isVert ? Math.min(a[1], b[1]) : Math.min(a[0], b[0]);
    const tMax = isVert ? Math.max(a[1], b[1]) : Math.max(a[0], b[0]);
    let voxelCount = 0;
    let weight = 0;
    let passMask = 0;
    for (let i = 0; i < uvVoxels.length; i++) {
      const vx = uvVoxels[i];
      if (isVert ? Math.abs(vx.nu) < 0.55 : Math.abs(vx.nv) < 0.55) continue;
      const perpCoord = isVert ? vx.u : vx.v;
      if (Math.abs(perpCoord - coord) > 0.14) continue;
      const tangCoord = isVert ? vx.v : vx.u;
      if (tangCoord < tMin - 0.08 || tangCoord > tMax + 0.08) continue;
      voxelCount++;
      weight += vx.weight;
      passMask |= vx.viewpointMask;
    }
    return { voxelCount, passes: popcount32(passMask), weight };
  };

  for (let iter = 0; iter < 32 && pts.length > 4; iter++) {
    const n = pts.length;
    let bestIdx = -1;
    let bestLen = Infinity;

    for (let i = 0; i < n; i++) {
      const iPrev = (i - 1 + n) % n;
      const iA = i;
      const iB = (i + 1) % n;
      const iNext = (i + 2) % n;
      const pPrev = pts[iPrev];
      const pA = pts[iA];
      const pB = pts[iB];
      const pNext = pts[iNext];

      const stepLen = Math.hypot(pB[0] - pA[0], pB[1] - pA[1]);
      if (stepLen >= 0.50 || stepLen >= bestLen) continue;

      const dot =
        (pA[0] - pPrev[0]) * (pNext[0] - pB[0]) +
        (pA[1] - pPrev[1]) * (pNext[1] - pB[1]);
      if (dot < -1e-4) continue;

      const ret = scoreWallSupport(pA, pB);
      const shouldCollapse = stepLen < 0.35 || ret.voxelCount < 3 || ret.passes < 2;
      if (!shouldCollapse) continue;

      bestLen = stepLen;
      bestIdx = i;
    }

    if (bestIdx < 0) break;

    const iPrev = (bestIdx - 1 + n) % n;
    const iA = bestIdx;
    const iB = (bestIdx + 1) % n;
    const iNext = (bestIdx + 2) % n;
    const pPrev = pts[iPrev];
    const pA = pts[iA];
    const pB = pts[iB];
    const pNext = pts[iNext];

    const sPrev = scoreWallSupport(pPrev, pA);
    const sNext = scoreWallSupport(pB, pNext);
    const lenPrev = Math.hypot(pA[0] - pPrev[0], pA[1] - pPrev[1]);
    const lenNext = Math.hypot(pNext[0] - pB[0], pNext[1] - pB[1]);
    const scorePrev = sPrev.passes * 10 + sPrev.weight * 0.25 + lenPrev;
    const scoreNext = sNext.passes * 10 + sNext.weight * 0.25 + lenNext;
    const isStepVertical = Math.abs(pB[0] - pA[0]) < Math.abs(pB[1] - pA[1]);

    if (scorePrev >= scoreNext) {
      if (isStepVertical) {
        pB[1] = pA[1];
        pNext[1] = pA[1];
      } else {
        pB[0] = pA[0];
        pNext[0] = pA[0];
      }
    } else {
      if (isStepVertical) {
        pA[1] = pB[1];
        pPrev[1] = pB[1];
      } else {
        pA[0] = pB[0];
        pPrev[0] = pB[0];
      }
    }
    pts = cleanOrthogonalPolygon(pts);
  }

  return cleanOrthogonalPolygon(pts);
}

function computeTopologySignature(pts: [number, number][]): string {
  const n = pts.length;
  if (n < 3) return '';
  let turns = '';
  for (let i = 0; i < n; i++) {
    const a = pts[(i - 1 + n) % n];
    const b = pts[i];
    const c = pts[(i + 1) % n];
    const cross = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
    turns += cross >= 0 ? '+' : '-';
  }
  return `${n}:${turns}`;
}

export class ShellEstimator {
  private static lockedFloorY: number | null = null;
  private static lockedYawRad: number | null = null;
  private static activeTopologySig: string | null = null;
  private static pendingTopologySig: string | null = null;
  private static pendingTopologyCount = 0;
  private static prevShell: ShellEstimate | null = null;

  public static reset(): void {
    this.lockedFloorY = null;
    this.lockedYawRad = null;
    this.activeTopologySig = null;
    this.pendingTopologySig = null;
    this.pendingTopologyCount = 0;
    this.prevShell = null;
  }

  public static estimateShell(grid: VoxelGrid): { shell: ShellEstimate; stats: ScanStats } {
    const camPos = grid.getLatestCamPos();
    const { floorY, floorConfidence, ceilingY, ceilingConfidence, provisionalCeilingY } =
      this.estimateFloorAndCeiling(grid, camPos[1]);

    grid.setEstimatedFloorY(floorY);

    const wallVoxels = this.collectWallVoxels(grid, floorY, provisionalCeilingY);
    const frameCount = grid.getFrameCount();
    const distinctViewpoints = grid.getDistinctViewpoints();
    const voxelCount = grid.getVoxelCount();
    const rejectedHallucinationFrames = grid.getRejectedFrames();

    const emptyShell: ShellEstimate = {
      valid: false,
      floorY: round3(floorY),
      floorConfidence: round2(floorConfidence),
      ceilingY: ceilingY !== null ? round3(ceilingY) : null,
      ceilingConfidence: round2(ceilingConfidence),
      provisionalCeilingY: round3(provisionalCeilingY),
      yawRad: 0,
      cornersXZ: [],
      walls: [],
      floorAreaSqM: 0,
      perimeterM: 0
    };

    if (wallVoxels.length < 25) {
      return {
        shell: emptyShell,
        stats: {
          voxelCount,
          wallVoxelCount: wallVoxels.length,
          frameCount,
          distinctViewpoints,
          readinessPct: Math.min(20, Math.round((wallVoxels.length / 25) * 20)),
          guidanceHint:
            rejectedHallucinationFrames >= 4
              ? 'Plain wall detected — aim slightly down at the floor-wall baseboard edge.'
              : 'Pan slowly along the walls and floor-wall baseboard edge.',
          rejectedHallucinationFrames,
          avgSigmaCm: 9.9
        }
      };
    }

    const yawRad = this.estimateManhattanYaw(wallVoxels, grid, floorY);
    const ux = Math.cos(yawRad);
    const uz = Math.sin(yawRad);
    const vx = -uz;
    const vz = ux;

    // Project wall voxels into Manhattan (u, v) frame with Over/Under furniture rejection
    const uvVoxels: UVWallVoxel[] = [];
    const plusUVoxels: UVWallVoxel[] = [];
    const minusUVoxels: UVWallVoxel[] = [];
    const plusVVoxels: UVWallVoxel[] = [];
    const minusVVoxels: UVWallVoxel[] = [];

    for (let i = 0; i < wallVoxels.length; i++) {
      const wv = wallVoxels[i];
      const invW = 1 / Math.max(1e-6, wv.sumWeight);
      const px = wv.wSumX * invW;
      const py = wv.wSumY * invW;
      const pz = wv.wSumZ * invW;
      const nLen = Math.hypot(wv.sumNx, wv.sumNz) || 1;
      const nx = wv.sumNx / nLen;
      const nz = wv.sumNz / nLen;

      // Over/Under furniture cancellation: if rays or camera passed behind a low/mid obstacle
      // (Band 0 under a table/chair or Band 2 over a table/desk), it is interior furniture, not a wall.
      if (py < floorY + 1.15 && !wv.isBaseboard) {
        let occludedBehind = false;
        const probes = [0.18, 0.30, 0.42];
        for (let p = 0; p < probes.length; p++) {
          const fc = grid.getFreeCellAtWorld(px - nx * probes[p], pz - nz * probes[p]);
          if (!fc) continue;
          const behindPasses = popcount32(fc.band2PassMask | fc.band0PassMask | fc.floorPassMask);
          if (fc.traversed || behindPasses >= 2) {
            occludedBehind = true;
            break;
          }
        }
        if (occludedBehind) continue;
      }

      const u = px * ux + pz * uz;
      const v = px * vx + pz * vz;
      const nu = nx * ux + nz * uz;
      const nv = nx * vx + nz * vz;

      const item: UVWallVoxel = {
        u,
        v,
        y: py,
        nu,
        nv,
        weight: wv.sumWeight,
        viewpointMask: wv.viewpointMask,
        isBaseboard: wv.isBaseboard
      };
      uvVoxels.push(item);

      if (nu > 0.80) plusUVoxels.push(item);
      else if (nu < -0.80) minusUVoxels.push(item);
      else if (nv > 0.80) plusVVoxels.push(item);
      else if (nv < -0.80) minusVVoxels.push(item);
    }

    const plusUPeaks = this.extractWallPeaks(plusUVoxels, 'u', floorY);
    const minusUPeaks = this.extractWallPeaks(minusUVoxels, 'u', floorY);
    const plusVPeaks = this.extractWallPeaks(plusVVoxels, 'v', floorY);
    const minusVPeaks = this.extractWallPeaks(minusVVoxels, 'v', floorY);

    let cornersUV = this.extractManhattanPolygon(
      grid,
      uvVoxels,
      ux,
      uz,
      vx,
      vz,
      plusUPeaks,
      minusUPeaks,
      plusVPeaks,
      minusVPeaks
    );

    if (cornersUV.length < 3) {
      return {
        shell: { ...emptyShell, yawRad },
        stats: {
          voxelCount,
          wallVoxelCount: wallVoxels.length,
          frameCount,
          distinctViewpoints,
          readinessPct: 25,
          guidanceHint: 'Keep panning across more walls to close the room perimeter.',
          rejectedHallucinationFrames,
          avgSigmaCm: 9.9
        }
      };
    }

    // Ensure CCW winding in (u, v) so inward normal is (-dv, du)
    let orderedUV = signedArea2D(cornersUV) < 0 ? cornersUV.slice().reverse() : cornersUV.slice();
    orderedUV = suppressArtificialSteps(cleanOrthogonalPolygon(orderedUV), uvVoxels);

    if (orderedUV.length < 3) {
      return {
        shell: { ...emptyShell, yawRad },
        stats: {
          voxelCount,
          wallVoxelCount: wallVoxels.length,
          frameCount,
          distinctViewpoints,
          readinessPct: 25,
          guidanceHint: 'Keep panning across more walls to close the room perimeter.',
          rejectedHallucinationFrames,
          avgSigmaCm: 9.9
        }
      };
    }

    // 3-cycle topology hysteresis to prevent corner flickering during live scanning
    const candidateSig = computeTopologySignature(orderedUV);
    if (this.prevShell !== null && this.prevShell.valid && this.activeTopologySig !== null) {
      if (candidateSig !== this.activeTopologySig) {
        if (candidateSig === this.pendingTopologySig) {
          this.pendingTopologyCount++;
        } else {
          this.pendingTopologySig = candidateSig;
          this.pendingTopologyCount = 1;
        }
        if (this.pendingTopologyCount < 3) {
          // Hold previous stable topology while updating snapped wall coordinates
          const prevUV: [number, number][] = this.prevShell.cornersXZ.map(([wx, wz]) => [
            wx * ux + wz * uz,
            wx * vx + wz * vz
          ]);
          const snappedPrev = this.snapEdgesToWallPeaks(
            signedArea2D(prevUV) < 0 ? prevUV.reverse() : prevUV,
            plusUPeaks,
            minusUPeaks,
            plusVPeaks,
            minusVPeaks
          );
          if (snappedPrev.length >= 3 && Math.abs(signedArea2D(snappedPrev)) >= 0.8) {
            orderedUV = snappedPrev;
          }
        } else {
          this.activeTopologySig = candidateSig;
          this.pendingTopologySig = null;
          this.pendingTopologyCount = 0;
        }
      } else {
        this.pendingTopologySig = null;
        this.pendingTopologyCount = 0;
      }
    } else {
      this.activeTopologySig = candidateSig;
      this.pendingTopologySig = null;
      this.pendingTopologyCount = 0;
    }

    orderedUV = cleanOrthogonalPolygon(orderedUV);

    const cornersXZ: [number, number][] = orderedUV.map(([u, v]) => [
      round3(u * ux + v * vx),
      round3(u * uz + v * vz)
    ]);

    const floorAreaSqM = round2(Math.abs(signedArea2D(cornersXZ)));
    const perimeterM = round2(perimeter2D(cornersXZ));

    if (floorAreaSqM < 0.8) {
      return {
        shell: { ...emptyShell, yawRad },
        stats: {
          voxelCount,
          wallVoxelCount: wallVoxels.length,
          frameCount,
          distinctViewpoints,
          readinessPct: 25,
          guidanceHint: 'Walk further into the room and sweep all 4 walls.',
          rejectedHallucinationFrames,
          avgSigmaCm: 9.9
        }
      };
    }

    const walls = this.scoreWallSegments(orderedUV, cornersXZ, uvVoxels, ux, uz, vx, vz);

    let readySum = 0;
    let lowestWall: DetectedWallSegment | null = null;
    let lowestScore = Infinity;
    let goodWalls = 0;
    let sigmaSum = 0;
    let sigmaCount = 0;

    for (const w of walls) {
      if (w.confidence === 'good') goodWalls++;
      if (w.sigmaCm < 9.9) {
        sigmaSum += w.sigmaCm;
        sigmaCount++;
      }
      const covFactor = Math.min(1, w.coveragePct / 55);
      const passFactor = Math.min(1, w.passCount / 3);
      const sigFactor = Math.max(0, Math.min(1, 1 - (w.sigmaCm - 0.8) / 3.2));
      const wallScore = 0.40 * covFactor + 0.40 * passFactor + 0.20 * sigFactor;
      readySum += wallScore;
      if (wallScore < lowestScore) {
        lowestScore = wallScore;
        lowestWall = w;
      }
    }

    const wallReadyAvg = walls.length > 0 ? readySum / walls.length : 0;
    const floorBonus = floorConfidence >= 0.4 ? 0.1 : 0;
    const baseScale = ENABLE_CEILING_AND_VOLUME ? 0.8 : 0.9;
    const ceilBonus = ENABLE_CEILING_AND_VOLUME && ceilingY !== null ? 0.1 : 0;
    const readinessPct = Math.min(100, Math.round((wallReadyAvg * baseScale + floorBonus + ceilBonus) * 100));
    const avgSigmaCm = sigmaCount > 0 ? round1(sigmaSum / sigmaCount) : 9.9;

    let guidanceHint = 'Walk past each wall from another angle for higher accuracy.';
    if (goodWalls === walls.length && walls.length >= 3) {
      guidanceHint = 'All walls locked at high precision! Tap Finish & Fine-Tune 2D Plan.';
    } else if (lowestWall) {
      if (lowestWall.coveragePct < 45) {
        guidanceHint = `Sweep Wall #${lowestWall.index + 1} (${lowestWall.lengthM.toFixed(2)}m) baseboard — ${lowestWall.coveragePct.toFixed(0)}% covered.`;
      } else if (lowestWall.passCount < 3) {
        guidanceHint = `Scan Wall #${lowestWall.index + 1} from ${3 - lowestWall.passCount} more pass(es) to lock accuracy.`;
      } else {
        guidanceHint = `Pass closer to Wall #${lowestWall.index + 1} to tighten ±${lowestWall.sigmaCm.toFixed(1)}cm.`;
      }
    }

    const finalShell: ShellEstimate = {
      valid: true,
      floorY: round3(floorY),
      floorConfidence: round2(floorConfidence),
      ceilingY: ceilingY !== null ? round3(ceilingY) : null,
      ceilingConfidence: round2(ceilingConfidence),
      provisionalCeilingY: round3(provisionalCeilingY),
      yawRad,
      cornersXZ,
      walls,
      floorAreaSqM,
      perimeterM
    };
    this.prevShell = finalShell;

    return {
      shell: finalShell,
      stats: {
        voxelCount,
        wallVoxelCount: wallVoxels.length,
        frameCount,
        distinctViewpoints,
        readinessPct,
        guidanceHint,
        rejectedHallucinationFrames,
        avgSigmaCm
      }
    };
  }

  private static estimateFloorAndCeiling(
    grid: VoxelGrid,
    camY: number
  ): {
    floorY: number;
    floorConfidence: number;
    ceilingY: number | null;
    ceilingConfidence: number;
    provisionalCeilingY: number;
  } {
    const BIN = 0.02;
    const floorBins = new Map<number, number>();
    let floorPlaneBestArea = 0;

    for (const p of grid.getTrackedPlanes()) {
      if (p.orientation !== 'horizontal') continue;
      if (p.centerY < camY - 0.45 && p.areaSqM >= 1.0) {
        const b = Math.round(p.centerY / BIN);
        floorBins.set(b, (floorBins.get(b) ?? 0) + p.areaSqM * 40);
        if (p.areaSqM > floorPlaneBestArea) floorPlaneBestArea = p.areaSqM;
      }
    }

    let upVoxelCount = 0;
    for (const v of grid.getVoxels()) {
      if (v.hits < 2) continue;
      const nLen = Math.hypot(v.sumNx, v.sumNy, v.sumNz) || 1;
      const ny = v.sumNy / nLen;
      const py = v.wSumY / Math.max(1e-6, v.sumWeight);
      if (ny > 0.70 && py < camY - 0.45) {
        upVoxelCount++;
        const b = Math.round(py / BIN);
        floorBins.set(b, (floorBins.get(b) ?? 0) + v.sumWeight * 4);
      }
    }

    if (upVoxelCount < 15 && floorBins.size === 0) {
      for (const v of grid.getVoxels()) {
        const nLen = Math.hypot(v.sumNx, v.sumNy, v.sumNz) || 1;
        const ny = v.sumNy / nLen;
        const py = v.wSumY / Math.max(1e-6, v.sumWeight);
        if (ny > 0.70 && py < camY - 0.45) {
          const b = Math.round(py / BIN);
          floorBins.set(b, (floorBins.get(b) ?? 0) + v.sumWeight * 4);
        }
      }
    }

    let floorY = camY - 1.30;
    let floorConfidence = 0;

    if (floorBins.size > 0) {
      const smoothed = new Map<number, number>();
      let maxW = 0;
      for (const [b] of floorBins) {
        const sw =
          0.25 * (floorBins.get(b - 1) ?? 0) +
          0.5 * (floorBins.get(b) ?? 0) +
          0.25 * (floorBins.get(b + 1) ?? 0);
        smoothed.set(b, sw);
        if (sw > maxW) maxW = sw;
      }

      const sortedBins = Array.from(smoothed.keys()).sort((a, b) => a - b);
      let chosenBin = sortedBins[0];
      for (const b of sortedBins) {
        if ((smoothed.get(b) ?? 0) >= maxW * 0.25) {
          chosenBin = b;
          break;
        }
      }

      let wSum = 0;
      let ySum = 0;
      for (let db = -2; db <= 2; db++) {
        const b = chosenBin + db;
        const w = floorBins.get(b) ?? 0;
        if (w > 0) {
          wSum += w;
          ySum += w * (b * BIN);
        }
      }
      if (wSum > 0) {
        floorY = ySum / wSum;
        floorConfidence = Math.min(1, Math.max(floorPlaneBestArea >= 2.0 ? 0.85 : 0, wSum / 50));
      }
    }

    if (this.lockedFloorY !== null && floorConfidence >= 0.35) {
      if (Math.abs(floorY - this.lockedFloorY) <= 0.15) {
        this.lockedFloorY = 0.85 * this.lockedFloorY + 0.15 * floorY;
        floorY = this.lockedFloorY;
      }
    } else if (floorConfidence >= 0.45 && grid.getDistinctViewpoints() >= 2) {
      this.lockedFloorY = floorY;
    }

    if (!ENABLE_CEILING_AND_VOLUME) {
      return {
        floorY,
        floorConfidence,
        ceilingY: null,
        ceilingConfidence: 0,
        provisionalCeilingY: floorY + 2.50
      };
    }

    // Ceiling fallback when enabled
    const ceilBins = new Map<number, number>();
    let ceilPlaneBestArea = 0;
    for (const p of grid.getTrackedPlanes()) {
      if (p.orientation !== 'horizontal') continue;
      if (p.centerY > floorY + 1.85 && p.centerY < floorY + 4.2 && p.areaSqM >= 0.8) {
        const b = Math.round(p.centerY / BIN);
        ceilBins.set(b, (ceilBins.get(b) ?? 0) + p.areaSqM * 100);
        if (p.areaSqM > ceilPlaneBestArea) ceilPlaneBestArea = p.areaSqM;
      }
    }
    for (const v of grid.getVoxels()) {
      if (v.hits < 2) continue;
      const nLen = Math.hypot(v.sumNx, v.sumNy, v.sumNz) || 1;
      const ny = v.sumNy / nLen;
      const py = v.wSumY / Math.max(1e-6, v.sumWeight);
      if (ny < -0.70 && py > floorY + 1.85 && py < floorY + 4.2) {
        const b = Math.round(py / BIN);
        ceilBins.set(b, (ceilBins.get(b) ?? 0) + v.sumWeight);
      }
    }

    let ceilingY: number | null = null;
    let ceilingConfidence = 0;
    if (ceilBins.size > 0) {
      let bestBin = 0;
      let bestW = 0;
      for (const [b] of ceilBins) {
        const sw =
          0.25 * (ceilBins.get(b - 1) ?? 0) +
          0.5 * (ceilBins.get(b) ?? 0) +
          0.25 * (ceilBins.get(b + 1) ?? 0);
        if (sw > bestW) {
          bestW = sw;
          bestBin = b;
        }
      }
      if (bestW >= 9 || ceilPlaneBestArea >= 0.8) {
        let wSum = 0;
        let ySum = 0;
        for (let db = -2; db <= 2; db++) {
          const b = bestBin + db;
          const w = ceilBins.get(b) ?? 0;
          if (w > 0) {
            wSum += w;
            ySum += w * (b * BIN);
          }
        }
        if (wSum > 0) {
          ceilingY = ySum / wSum;
          ceilingConfidence = Math.min(1, bestW / 40);
        }
      }
    }

    return {
      floorY,
      floorConfidence,
      ceilingY,
      ceilingConfidence,
      provisionalCeilingY: ceilingY ?? floorY + 2.50
    };
  }

  private static collectWallVoxels(
    grid: VoxelGrid,
    floorY: number,
    provisionalCeilingY: number
  ): VoxelCell[] {
    const minY = floorY - 0.04;
    const maxY = provisionalCeilingY - 0.05;
    const out: VoxelCell[] = [];

    for (const v of grid.getVoxels()) {
      if (v.hits < 2 && !v.isBaseboard) continue;
      const py = v.wSumY / Math.max(1e-6, v.sumWeight);
      if (py < minY || py > maxY) continue;
      if (v.isBaseboard) {
        out.push(v);
        continue;
      }
      const nLen = Math.hypot(v.sumNx, v.sumNy, v.sumNz) || 1;
      const ny = v.sumNy / nLen;
      if (Math.abs(ny) < 0.36 && py >= floorY + 0.04) {
        out.push(v);
      }
    }

    if (out.length < 25) {
      out.length = 0;
      for (const v of grid.getVoxels()) {
        const py = v.wSumY / Math.max(1e-6, v.sumWeight);
        if (py < minY || py > maxY) continue;
        if (v.isBaseboard) {
          out.push(v);
          continue;
        }
        const nLen = Math.hypot(v.sumNx, v.sumNy, v.sumNz) || 1;
        const ny = v.sumNy / nLen;
        if (Math.abs(ny) < 0.36 && py >= floorY + 0.04) {
          out.push(v);
        }
      }
    }

    return out;
  }

  private static estimateManhattanYaw(
    wallVoxels: VoxelCell[],
    grid: VoxelGrid,
    floorY: number
  ): number {
    const hist = new Float64Array(90);

    for (let i = 0; i < wallVoxels.length; i++) {
      const v = wallVoxels[i];
      const ang = Math.atan2(v.sumNz, v.sumNx);
      const deg = (((ang * 180) / Math.PI) % 90 + 90) % 90;
      const bin = Math.floor(deg) % 90;
      const py = v.wSumY / Math.max(1e-6, v.sumWeight);
      const passes = Math.max(1, popcount32(v.viewpointMask));
      const bandBoost = v.isBaseboard || py > floorY + 1.15 ? 1.5 : 1.0;
      hist[bin] += v.sumWeight * passes * bandBoost;
    }

    for (const p of grid.getTrackedPlanes()) {
      if (p.orientation === 'vertical' && p.normalXZ) {
        const ang = Math.atan2(p.normalXZ[1], p.normalXZ[0]);
        const deg = (((ang * 180) / Math.PI) % 90 + 90) % 90;
        const bin = Math.floor(deg) % 90;
        hist[bin] += p.areaSqM * 60;
      }
    }

    const smoothed = new Float64Array(90);
    let peakIdx = 0;
    let peakVal = -1;
    for (let i = 0; i < 90; i++) {
      const s =
        0.15 * hist[(i - 2 + 90) % 90] +
        0.22 * hist[(i - 1 + 90) % 90] +
        0.26 * hist[i] +
        0.22 * hist[(i + 1) % 90] +
        0.15 * hist[(i + 2) % 90];
      smoothed[i] = s;
      if (s > peakVal) {
        peakVal = s;
        peakIdx = i;
      }
    }

    const y1 = smoothed[(peakIdx - 1 + 90) % 90];
    const y2 = smoothed[peakIdx];
    const y3 = smoothed[(peakIdx + 1) % 90];
    const denom = 2 * (y1 - 2 * y2 + y3);
    const delta = Math.abs(denom) > 1e-9 ? Math.max(-0.5, Math.min(0.5, (y1 - y3) / denom)) : 0;
    const peakDeg = (((peakIdx + 0.5 + delta) % 90) + 90) % 90;
    const rawMod90Rad = (peakDeg * Math.PI) / 180;

    if (this.lockedYawRad !== null) {
      const halfPi = Math.PI * 0.5;
      const k = Math.round((this.lockedYawRad - rawMod90Rad) / halfPi);
      const unwrapped = rawMod90Rad + k * halfPi;
      const diff = unwrapped - this.lockedYawRad;
      if (Math.abs(diff) < (6 * Math.PI) / 180) {
        this.lockedYawRad += Math.max(-0.004, Math.min(0.004, diff * 0.25));
      }
      return this.lockedYawRad;
    }

    if (wallVoxels.length >= 45 && grid.getDistinctViewpoints() >= 2) {
      this.lockedYawRad = rawMod90Rad;
    }

    return rawMod90Rad;
  }

  private static extractWallPeaks(
    familyVoxels: UVWallVoxel[],
    primaryAxis: 'u' | 'v',
    floorY: number
  ): WallPeak[] {
    if (familyVoxels.length < 4) return [];

    // 1. Aggregate into (10cm tangent slot, passBit) buckets so lingering frames in one spot
    // cannot outvote independent passes.
    interface SlotPassAgg {
      perpBin: number;
      passBit: number;
      sumCW: number;
      sumW: number;
      hasUpper: boolean;
      hasBaseboard: boolean;
    }
    const slotPasses = new Map<number, SlotPassAgg>();

    for (let i = 0; i < familyVoxels.length; i++) {
      const wv = familyVoxels[i];
      const coord = primaryAxis === 'u' ? wv.u : wv.v;
      const perp = primaryAxis === 'u' ? wv.v : wv.u;
      const perpBin = Math.floor(perp / 0.10);
      const mask = wv.viewpointMask >>> 0;
      const nBits = Math.max(1, popcount32(mask));
      const wShare = wv.weight / nBits;
      const isUpper = wv.y > floorY + 1.15;

      if (mask === 0) {
        const key = (perpBin + 2048) * 32;
        let agg = slotPasses.get(key);
        if (!agg) {
          agg = { perpBin, passBit: 1, sumCW: 0, sumW: 0, hasUpper: false, hasBaseboard: false };
          slotPasses.set(key, agg);
        }
        agg.sumCW += coord * wv.weight;
        agg.sumW += wv.weight;
        if (isUpper) agg.hasUpper = true;
        if (wv.isBaseboard) agg.hasBaseboard = true;
        continue;
      }

      for (let b = 0; b < 32; b++) {
        const bit = (1 << b) >>> 0;
        if ((mask & bit) === 0) continue;
        const key = (perpBin + 2048) * 32 + b;
        let agg = slotPasses.get(key);
        if (!agg) {
          agg = { perpBin, passBit: bit, sumCW: 0, sumW: 0, hasUpper: false, hasBaseboard: false };
          slotPasses.set(key, agg);
        }
        agg.sumCW += coord * wShare;
        agg.sumW += wShare;
        if (isUpper) agg.hasUpper = true;
        if (wv.isBaseboard) agg.hasBaseboard = true;
      }
    }

    const entries: {
      coord: number;
      weight: number;
      perpBin: number;
      passBit: number;
      hasUpper: boolean;
      hasBaseboard: boolean;
    }[] = [];

    for (const agg of slotPasses.values()) {
      if (agg.sumW <= 0) continue;
      entries.push({
        coord: agg.sumCW / agg.sumW,
        weight: Math.min(1.5, agg.sumW),
        perpBin: agg.perpBin,
        passBit: agg.passBit,
        hasUpper: agg.hasUpper,
        hasBaseboard: agg.hasBaseboard
      });
    }

    if (entries.length < 3) return [];

    // 2. Build 2cm pass-weighted histogram to locate candidate peaks
    const BIN = 0.02;
    const hist = new Map<number, number>();
    let minBin = Infinity;
    let maxBin = -Infinity;

    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      const b = Math.round(e.coord / BIN);
      const boost = e.hasUpper || e.hasBaseboard ? 1.25 : 1.0;
      hist.set(b, (hist.get(b) ?? 0) + e.weight * boost);
      if (b < minBin) minBin = b;
      if (b > maxBin) maxBin = b;
    }

    const smoothed = new Map<number, number>();
    let maxSmooth = 0;
    for (let b = minBin; b <= maxBin; b++) {
      const sw =
        0.1 * (hist.get(b - 2) ?? 0) +
        0.2 * (hist.get(b - 1) ?? 0) +
        0.4 * (hist.get(b) ?? 0) +
        0.2 * (hist.get(b + 1) ?? 0) +
        0.1 * (hist.get(b + 2) ?? 0);
      if (sw > 0) {
        smoothed.set(b, sw);
        if (sw > maxSmooth) maxSmooth = sw;
      }
    }

    const candidates: { bin: number; score: number }[] = [];
    for (let b = minBin; b <= maxBin; b++) {
      const cur = smoothed.get(b) ?? 0;
      if (cur < maxSmooth * 0.12) continue;
      if (cur >= (smoothed.get(b - 1) ?? 0) && cur >= (smoothed.get(b + 1) ?? 0)) {
        candidates.push({ bin: b, score: cur });
      }
    }

    candidates.sort((a, b) => b.score - a.score);
    const chosenBins: number[] = [];
    for (const cand of candidates) {
      if (chosenBins.every((cb) => Math.abs(cb - cand.bin) >= 18)) {
        chosenBins.push(cand.bin);
      }
    }

    // 3. Kernel Mode + Tukey Biweight M-Estimator (8cm cutoff) per peak
    const TUKEY_C = 0.08;
    const peaks: WallPeak[] = [];

    for (const cb of chosenBins) {
      const roughCoord = cb * BIN;
      const local = entries.filter((e) => Math.abs(e.coord - roughCoord) <= 0.22);
      if (local.length < 3) continue;

      // Kernel mode (bandwidth 3cm) across 2cm grid
      let bestModeCoord = roughCoord;
      let bestModeDensity = -1;
      for (let mBin = cb - 10; mBin <= cb + 10; mBin++) {
        const mc = mBin * BIN;
        let density = 0;
        for (let i = 0; i < local.length; i++) {
          const dist = Math.abs(local[i].coord - mc);
          if (dist < 0.035) {
            const k = 1 - dist / 0.035;
            density += local[i].weight * k;
          }
        }
        if (density > bestModeDensity) {
          bestModeDensity = density;
          bestModeCoord = mc;
        }
      }

      // 3 iterations of Tukey Biweight IRLS
      let cHat = bestModeCoord;
      for (let iter = 0; iter < 3; iter++) {
        let wSum = 0;
        let cSum = 0;
        for (let i = 0; i < local.length; i++) {
          const r = local[i].coord - cHat;
          const ar = Math.abs(r);
          if (ar >= TUKEY_C) continue;
          const u = r / TUKEY_C;
          const tukeyW = local[i].weight * (1 - u * u) * (1 - u * u);
          wSum += tukeyW;
          cSum += tukeyW * local[i].coord;
        }
        if (wSum > 1e-6) {
          cHat = cSum / wSum;
        }
      }

      let inlierWeight = 0;
      let inlierPassMask = 0;
      let perpMin = Infinity;
      let perpMax = -Infinity;
      let upperHits = 0;
      let baseboardHits = 0;
      let inlierCount = 0;
      const perpBins = new Set<number>();

      for (let i = 0; i < local.length; i++) {
        const e = local[i];
        const ar = Math.abs(e.coord - cHat);
        if (ar >= TUKEY_C) continue;
        const u = ar / TUKEY_C;
        const tukeyW = e.weight * (1 - u * u) * (1 - u * u);
        if (tukeyW <= 0) continue;

        inlierCount++;
        inlierWeight += tukeyW;
        inlierPassMask = (inlierPassMask | e.passBit) >>> 0;
        perpBins.add(e.perpBin);
        const p0 = e.perpBin * 0.10;
        const p1 = p0 + 0.10;
        if (p0 < perpMin) perpMin = p0;
        if (p1 > perpMax) perpMax = p1;
        if (e.hasUpper) upperHits++;
        if (e.hasBaseboard) baseboardHits++;
      }

      const spanM = perpBins.size * 0.10;
      const inlierPasses = popcount32(inlierPassMask);
      if (inlierCount >= 3 && spanM >= 0.25 && inlierWeight > 0) {
        peaks.push({
          coord: cHat,
          perpMin,
          perpMax,
          spanM,
          weight: inlierWeight,
          voxelCount: inlierCount,
          upperWallHits: upperHits,
          baseboardHits,
          inlierPasses,
          inlierPassMask
        });
      }
    }

    return peaks;
  }

  private static extractManhattanPolygon(
    grid: VoxelGrid,
    uvVoxels: UVWallVoxel[],
    ux: number,
    uz: number,
    vx: number,
    vz: number,
    plusUPeaks: WallPeak[],
    minusUPeaks: WallPeak[],
    plusVPeaks: WallPeak[],
    minusVPeaks: WallPeak[]
  ): [number, number][] {
    const distinctViewpoints = grid.getDistinctViewpoints();
    const minScore = distinctViewpoints >= 2 ? 1.15 : 0.50;

    let uMin = Infinity;
    let uMax = -Infinity;
    let vMin = Infinity;
    let vMax = -Infinity;

    const freeUVs: { u: number; v: number; traversed: boolean; floorPasses: number }[] = [];
    for (const fc of grid.getFreeCells()) {
      const floorPasses = popcount32(fc.floorPassMask);
      const rayPasses = popcount32(fc.band0PassMask | fc.band1PassMask | fc.band2PassMask);
      const score = (fc.traversed ? 10 : 0) + floorPasses * 1.8 + rayPasses * 1.1;
      if (score < minScore) continue;

      const wx = (fc.kx + 0.5) * OCC_CELL;
      const wz = (fc.kz + 0.5) * OCC_CELL;
      const u = wx * ux + wz * uz;
      const v = wx * vx + wz * vz;
      freeUVs.push({ u, v, traversed: fc.traversed, floorPasses });
      if (u < uMin) uMin = u;
      if (u > uMax) uMax = u;
      if (v < vMin) vMin = v;
      if (v > vMax) vMax = v;
    }

    if (freeUVs.length < 4) return [];

    for (let i = 0; i < uvVoxels.length; i++) {
      const { u, v } = uvVoxels[i];
      if (u < uMin) uMin = u;
      if (u > uMax) uMax = u;
      if (v < vMin) vMin = v;
      if (v > vMax) vMax = v;
    }

    uMin -= 0.50;
    vMin -= 0.50;
    uMax += 0.50;
    vMax += 0.50;

    const maxSpan = Math.max(uMax - uMin, vMax - vMin);
    const cellM = maxSpan > 22.0 ? maxSpan / 260 : OCC_CELL;
    const cols = Math.min(280, Math.max(8, Math.ceil((uMax - uMin) / cellM)));
    const rows = Math.min(280, Math.max(8, Math.ceil((vMax - vMin) / cellM)));
    const total = cols * rows;
    let occ = new Uint8Array(total);
    const travCount = new Uint16Array(total);
    const seedMask = new Uint8Array(total);

    for (let i = 0; i < freeUVs.length; i++) {
      const cu = Math.floor((freeUVs[i].u - uMin) / cellM);
      const cv = Math.floor((freeUVs[i].v - vMin) / cellM);
      if (cu >= 1 && cu < cols - 1 && cv >= 1 && cv < rows - 1) {
        const idx = cv * cols + cu;
        occ[idx] = 1;
        if (freeUVs[i].traversed) {
          travCount[idx]++;
          seedMask[idx] = 1;
        } else if (freeUVs[i].floorPasses >= 2) {
          seedMask[idx] = 1;
        }
      }
    }

    // Morphological close (3x3 dilate then erode) to remove rotation moire holes
    const dilated = new Uint8Array(total);
    for (let r = 1; r < rows - 1; r++) {
      for (let c = 1; c < cols - 1; c++) {
        if (occ[r * cols + c] === 1) {
          for (let dr = -1; dr <= 1; dr++) {
            for (let dc = -1; dc <= 1; dc++) {
              dilated[(r + dr) * cols + (c + dc)] = 1;
            }
          }
        }
      }
    }
    const closed = new Uint8Array(total);
    for (let r = 1; r < rows - 1; r++) {
      for (let c = 1; c < cols - 1; c++) {
        let all = 1;
        for (let dr = -1; dr <= 1 && all === 1; dr++) {
          for (let dc = -1; dc <= 1; dc++) {
            if (dilated[(r + dr) * cols + (c + dc)] === 0) {
              all = 0;
              break;
            }
          }
        }
        closed[r * cols + c] = all;
      }
    }
    occ = closed;

    // Trim narrow untraversed doorway/window protrusions outside strong wall peaks
    this.closeUntraversedDoorwayNecks(
      occ,
      travCount,
      cols,
      rows,
      uMin,
      vMin,
      cellM,
      plusUPeaks,
      minusUPeaks,
      plusVPeaks,
      minusVPeaks
    );

    // Flood-fill interior from traversed + multi-pass floor seeds, blocked by strong wall barriers
    this.floodKeepReachableInterior(
      occ,
      seedMask,
      travCount,
      cols,
      rows,
      uMin,
      vMin,
      cellM,
      plusUPeaks,
      minusUPeaks,
      plusVPeaks,
      minusVPeaks
    );

    const maxHoleCells = Math.max(16, Math.round(3.5 / (cellM * cellM)));
    this.fillSmallInteriorHoles(occ, cols, rows, maxHoleCells);

    // Solve exact polygon using the Orthogonal Wall-Line Arrangement before collapsing
    // disconnected occ blobs (e.g. if user scanned from separate spots around a table).
    const arranged = this.solveWallLineArrangement(
      occ,
      travCount,
      cols,
      rows,
      uMin,
      vMin,
      cellM,
      distinctViewpoints,
      plusUPeaks,
      minusUPeaks,
      plusVPeaks,
      minusVPeaks
    );

    if (arranged.length >= 4 && Math.abs(signedArea2D(arranged)) >= 0.8) {
      return arranged;
    }

    this.keepMainComponent(occ, travCount, cols, rows);

    // Fallback: trace cleaned occ directly during early bootstrap frames
    for (let pass = 0; pass < 8; pass++) {
      let changed = false;
      for (let r = 1; r < rows - 2; r++) {
        for (let c = 1; c < cols - 2; c++) {
          const a = occ[r * cols + c];
          const b = occ[r * cols + c + 1];
          const d = occ[(r + 1) * cols + c];
          const e = occ[(r + 1) * cols + c + 1];
          if (a === 1 && e === 1 && b === 0 && d === 0) {
            occ[r * cols + c + 1] = 1;
            changed = true;
          } else if (b === 1 && d === 1 && a === 0 && e === 0) {
            occ[r * cols + c] = 1;
            changed = true;
          }
        }
      }
      if (!changed) break;
    }

    const rawLoopUV = this.traceBoundaryLoop(occ, cols, rows, uMin, vMin, cellM);
    if (rawLoopUV.length < 4) return [];

    let simplified = simplifyOrthogonalLoop(rawLoopUV, 0.36);
    if (simplified.length < 4) return [];
    if (signedArea2D(simplified) < 0) simplified.reverse();
    simplified = this.snapEdgesToWallPeaks(
      simplified,
      plusUPeaks,
      minusUPeaks,
      plusVPeaks,
      minusVPeaks
    );
    return simplifyOrthogonalLoop(simplified, 0.30);
  }

  private static floodKeepReachableInterior(
    occ: Uint8Array,
    seedMask: Uint8Array,
    travCount: Uint16Array,
    cols: number,
    rows: number,
    uMin: number,
    vMin: number,
    cellM: number,
    plusUPeaks: WallPeak[],
    minusUPeaks: WallPeak[],
    plusVPeaks: WallPeak[],
    minusVPeaks: WallPeak[]
  ): void {
    // Build thin wall barrier mask for strong confirmed walls so single-pass leaks cannot bleed past
    const wallBarrier = new Uint8Array(cols * rows);
    const markU = (peaks: WallPeak[], offsetSign: number) => {
      for (const pk of peaks) {
        if (pk.inlierPasses < 2 && pk.spanM < 0.9) continue;
        const cu = Math.max(1, Math.min(cols - 2, Math.floor((pk.coord - offsetSign * 0.04 - uMin) / cellM)));
        const cv0 = Math.max(1, Math.floor((pk.perpMin - vMin) / cellM));
        const cv1 = Math.min(rows - 2, Math.ceil((pk.perpMax - vMin) / cellM));
        for (let cv = cv0; cv <= cv1; cv++) {
          const idx = cv * cols + cu;
          if (travCount[idx] === 0) wallBarrier[idx] = 1;
        }
      }
    };
    const markV = (peaks: WallPeak[], offsetSign: number) => {
      for (const pk of peaks) {
        if (pk.inlierPasses < 2 && pk.spanM < 0.9) continue;
        const cv = Math.max(1, Math.min(rows - 2, Math.floor((pk.coord - offsetSign * 0.04 - vMin) / cellM)));
        const cu0 = Math.max(1, Math.floor((pk.perpMin - uMin) / cellM));
        const cu1 = Math.min(cols - 2, Math.ceil((pk.perpMax - uMin) / cellM));
        for (let cu = cu0; cu <= cu1; cu++) {
          const idx = cv * cols + cu;
          if (travCount[idx] === 0) wallBarrier[idx] = 1;
        }
      }
    };
    markU(plusUPeaks, 1);
    markU(minusUPeaks, -1);
    markV(plusVPeaks, 1);
    markV(minusVPeaks, -1);

    const total = cols * rows;
    const reached = new Uint8Array(total);
    const queue = new Int32Array(total);
    let qh = 0;
    let qt = 0;

    for (let i = 0; i < total; i++) {
      if (occ[i] === 1 && seedMask[i] === 1) {
        reached[i] = 1;
        queue[qt++] = i;
      }
    }

    if (qt === 0) return;

    while (qh < qt) {
      const cur = queue[qh++];
      const r = Math.floor(cur / cols);
      const c = cur - r * cols;
      const nbs = [
        c > 0 ? cur - 1 : -1,
        c + 1 < cols ? cur + 1 : -1,
        r > 0 ? cur - cols : -1,
        r + 1 < rows ? cur + cols : -1
      ];
      for (const nb of nbs) {
        if (nb === -1 || occ[nb] === 0 || reached[nb] === 1) continue;
        if (wallBarrier[nb] === 1) continue;
        reached[nb] = 1;
        queue[qt++] = nb;
      }
    }

    for (let i = 0; i < total; i++) {
      if (reached[i] === 0) occ[i] = 0;
    }
  }

  private static solveWallLineArrangement(
    occ: Uint8Array,
    travCount: Uint16Array,
    cols: number,
    rows: number,
    uMin: number,
    vMin: number,
    cellM: number,
    distinctViewpoints: number,
    plusUPeaks: WallPeak[],
    minusUPeaks: WallPeak[],
    plusVPeaks: WallPeak[],
    minusVPeaks: WallPeak[]
  ): [number, number][] {
    // 1. Find flooded occ bounding box
    let minC = cols;
    let maxC = -1;
    let minR = rows;
    let maxR = -1;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        if (occ[r * cols + c] === 1) {
          if (c < minC) minC = c;
          if (c > maxC) maxC = c;
          if (r < minR) minR = r;
          if (r > maxR) maxR = r;
        }
      }
    }
    if (maxC < minC || maxR < minR) return [];

    const occUMin = uMin + minC * cellM;
    const occUMax = uMin + (maxC + 1) * cellM;
    const occVMin = vMin + minR * cellM;
    const occVMax = vMin + (maxR + 1) * cellM;

    const isReliable = (pk: WallPeak) =>
      pk.inlierPasses >= 2 || (distinctViewpoints <= 1 && pk.spanM >= 0.40) || pk.weight >= 1.8;

    const rawULines: AxisLine[] = [];
    for (const pk of plusUPeaks) {
      if (!isReliable(pk)) continue;
      rawULines.push({
        coord: pk.coord,
        fromPeak: true,
        weight: pk.weight,
        inlierPasses: pk.inlierPasses,
        upperHits: pk.upperWallHits,
        baseboardHits: pk.baseboardHits,
        perpMin: pk.perpMin,
        perpMax: pk.perpMax,
        side: '+'
      });
    }
    for (const pk of minusUPeaks) {
      if (!isReliable(pk)) continue;
      rawULines.push({
        coord: pk.coord,
        fromPeak: true,
        weight: pk.weight,
        inlierPasses: pk.inlierPasses,
        upperHits: pk.upperWallHits,
        baseboardHits: pk.baseboardHits,
        perpMin: pk.perpMin,
        perpMax: pk.perpMax,
        side: '-'
      });
    }

    const rawVLines: AxisLine[] = [];
    for (const pk of plusVPeaks) {
      if (!isReliable(pk)) continue;
      rawVLines.push({
        coord: pk.coord,
        fromPeak: true,
        weight: pk.weight,
        inlierPasses: pk.inlierPasses,
        upperHits: pk.upperWallHits,
        baseboardHits: pk.baseboardHits,
        perpMin: pk.perpMin,
        perpMax: pk.perpMax,
        side: '+'
      });
    }
    for (const pk of minusVPeaks) {
      if (!isReliable(pk)) continue;
      rawVLines.push({
        coord: pk.coord,
        fromPeak: true,
        weight: pk.weight,
        inlierPasses: pk.inlierPasses,
        upperHits: pk.upperWallHits,
        baseboardHits: pk.baseboardHits,
        perpMin: pk.perpMin,
        perpMax: pk.perpMax,
        side: '-'
      });
    }

    // Add outer bounding lines only where no real wall peak bounds that side
    if (!rawULines.some((l) => l.coord <= occUMin + 0.35)) {
      rawULines.push({
        coord: occUMin,
        fromPeak: false,
        weight: 0.1,
        inlierPasses: 0,
        upperHits: 0,
        baseboardHits: 0,
        perpMin: occVMin,
        perpMax: occVMax,
        side: 'bound'
      });
    }
    if (!rawULines.some((l) => l.coord >= occUMax - 0.35)) {
      rawULines.push({
        coord: occUMax,
        fromPeak: false,
        weight: 0.1,
        inlierPasses: 0,
        upperHits: 0,
        baseboardHits: 0,
        perpMin: occVMin,
        perpMax: occVMax,
        side: 'bound'
      });
    }
    if (!rawVLines.some((l) => l.coord <= occVMin + 0.35)) {
      rawVLines.push({
        coord: occVMin,
        fromPeak: false,
        weight: 0.1,
        inlierPasses: 0,
        upperHits: 0,
        baseboardHits: 0,
        perpMin: occUMin,
        perpMax: occUMax,
        side: 'bound'
      });
    }
    if (!rawVLines.some((l) => l.coord >= occVMax - 0.35)) {
      rawVLines.push({
        coord: occVMax,
        fromPeak: false,
        weight: 0.1,
        inlierPasses: 0,
        upperHits: 0,
        baseboardHits: 0,
        perpMin: occUMin,
        perpMax: occUMax,
        side: 'bound'
      });
    }

    const hasPerpBridge = (coordA: number, coordB: number, perpLines: AxisLine[]): boolean => {
      const lo = Math.min(coordA, coordB);
      const hi = Math.max(coordA, coordB);
      for (const p of perpLines) {
        if (!p.fromPeak || p.inlierPasses < 2) continue;
        const overlap = Math.min(p.perpMax, hi) - Math.max(p.perpMin, lo);
        if (overlap >= 0.10) return true;
      }
      return false;
    };

    const coalesceLines = (lines: AxisLine[], perpLines: AxisLine[]): AxisLine[] => {
      const sorted = lines.slice().sort((a, b) => a.coord - b.coord);
      const merged: AxisLine[] = [];
      for (const ln of sorted) {
        let mergedIntoIdx = -1;
        for (let k = merged.length - 1; k >= 0; k--) {
          const prev = merged[k];
          const diff = Math.abs(ln.coord - prev.coord);
          if (diff >= 0.35) break;
          const isGeneralClose = diff < 0.18;
          const isSameSideNear =
            ln.side === prev.side &&
            ln.side !== 'bound' &&
            diff < 0.35 &&
            !hasPerpBridge(prev.coord, ln.coord, perpLines);
          if (isGeneralClose || isSameSideNear) {
            mergedIntoIdx = k;
            break;
          }
        }
        if (mergedIntoIdx >= 0) {
          const prev = merged[mergedIntoIdx];
          const lnScore = (ln.fromPeak ? 10 : 0) + ln.inlierPasses * 3 + ln.weight;
          const prevScore = (prev.fromPeak ? 10 : 0) + prev.inlierPasses * 3 + prev.weight;
          if (lnScore > prevScore) {
            merged[mergedIntoIdx] = ln;
          }
        } else {
          merged.push(ln);
        }
      }
      if (merged.length > 20) {
        const first = merged[0];
        const last = merged[merged.length - 1];
        const inner = merged
          .slice(1, -1)
          .sort((a, b) => (b.inlierPasses * 3 + b.weight) - (a.inlierPasses * 3 + a.weight))
          .slice(0, 18);
        return [first, ...inner, last].sort((a, b) => a.coord - b.coord);
      }
      return merged;
    };

    const uLines = coalesceLines(rawULines, rawVLines);
    const vLines = coalesceLines(rawVLines, rawULines);
    const K = uLines.length - 1;
    const M = vLines.length - 1;
    if (K < 1 || M < 1) return [];

    // 2. Classify each arrangement cell R_{i,j} = [u_i, u_{i+1}] x [v_j, v_{j+1}] as INSIDE/OUTSIDE
    const cellIn = new Uint8Array(K * M);
    const cellTrav = new Uint8Array(K * M);

    for (let j = 0; j < M; j++) {
      const v0 = vLines[j].coord;
      const v1 = vLines[j + 1].coord;
      const dv = v1 - v0;
      if (dv < 0.04) continue;
      const r0 = Math.max(0, Math.floor((v0 - vMin) / cellM + 0.25));
      const r1 = Math.min(rows - 1, Math.floor((v1 - vMin) / cellM - 0.25));
      if (r1 < r0) continue;

      for (let i = 0; i < K; i++) {
        const u0 = uLines[i].coord;
        const u1 = uLines[i + 1].coord;
        const du = u1 - u0;
        if (du < 0.04) continue;
        const c0 = Math.max(0, Math.floor((u0 - uMin) / cellM + 0.25));
        const c1 = Math.min(cols - 1, Math.floor((u1 - uMin) / cellM - 0.25));
        if (c1 < c0) continue;

        let totalCells = 0;
        let occSum = 0;
        let hasTrav = false;
        for (let r = r0; r <= r1; r++) {
          for (let c = c0; c <= c1; c++) {
            totalCells++;
            const idx = r * cols + c;
            if (occ[idx] === 1) occSum++;
            if (travCount[idx] > 0) hasTrav = true;
          }
        }
        const frac = totalCells > 0 ? occSum / totalCells : 0;
        if (hasTrav || frac >= 0.30 || (Math.min(du, dv) < 0.45 && frac >= 0.22)) {
          cellIn[j * K + i] = 1;
        }
        if (hasTrav) {
          cellTrav[j * K + i] = 1;
        }
      }
    }

    // Keep main connected component of arrangement cells
    this.keepMainComponent(cellIn, cellTrav, K, M);

    // Fill interior enclosed holes (< 4.5 m^2) inside arrangement
    const visitedExt = new Uint8Array(K * M);
    const q = new Int32Array(K * M);
    let qh = 0;
    let qt = 0;
    const pushExt = (idx: number) => {
      if (cellIn[idx] === 0 && visitedExt[idx] === 0) {
        visitedExt[idx] = 1;
        q[qt++] = idx;
      }
    };
    for (let i = 0; i < K; i++) {
      pushExt(i);
      pushExt((M - 1) * K + i);
    }
    for (let j = 0; j < M; j++) {
      pushExt(j * K);
      pushExt(j * K + K - 1);
    }
    while (qh < qt) {
      const cur = q[qh++];
      const j = Math.floor(cur / K);
      const i = cur - j * K;
      if (i > 0) pushExt(cur - 1);
      if (i + 1 < K) pushExt(cur + 1);
      if (j > 0) pushExt(cur - K);
      if (j + 1 < M) pushExt(cur + K);
    }
    for (let idx = 0; idx < K * M; idx++) {
      if (cellIn[idx] === 0 && visitedExt[idx] === 0) {
        const j = Math.floor(idx / K);
        const i = idx - j * K;
        const area = (uLines[i + 1].coord - uLines[i].coord) * (vLines[j + 1].coord - vLines[j].coord);
        if (area < 4.5) cellIn[idx] = 1;
      }
    }

    // 3. Appliance / Wardrobe Bridging & Empty-Corner Completion
    for (let pass = 0; pass < 3; pass++) {
      let changed = false;
      for (let j = 0; j < M; j++) {
        for (let i = 0; i < K; i++) {
          const idx = j * K + i;
          if (cellIn[idx] === 1) continue;
          const du = uLines[i + 1].coord - uLines[i].coord;
          const dv = vLines[j + 1].coord - vLines[j].coord;

          const inL = i > 0 && cellIn[j * K + (i - 1)] === 1;
          const inR = i + 1 < K && cellIn[j * K + (i + 1)] === 1;
          const inD = j > 0 && cellIn[(j - 1) * K + i] === 1;
          const inU = j + 1 < M && cellIn[(j + 1) * K + i] === 1;
          const inCount = (inL ? 1 : 0) + (inR ? 1 : 0) + (inD ? 1 : 0) + (inU ? 1 : 0);

          // Enclosed by 3+ sides -> fill indentation (e.g. alcove or appliance pocket)
          if (inCount >= 3) {
            if (Math.min(du, dv) <= 1.25) {
              cellIn[idx] = 1;
              changed = true;
              continue;
            }
          }

          // Along-wall appliance/wardrobe pocket: flanked on opposite sides along U or V with shallow depth
          if (inL && inR && (inD !== inU) && du <= 1.25 && dv <= 0.85) {
            cellIn[idx] = 1;
            changed = true;
            continue;
          }
          if (inD && inU && (inL !== inR) && dv <= 1.25 && du <= 0.85) {
            cellIn[idx] = 1;
            changed = true;
            continue;
          }

          // Corner notch: flanked on 2 orthogonal sides (one U, one V)
          if ((inL !== inR) && (inD !== inU)) {
            const uFace = inL ? uLines[i] : uLines[i + 1];
            const vFace = inD ? vLines[j] : vLines[j + 1];
            const uStrong =
              uFace.fromPeak &&
              uFace.inlierPasses >= 2 &&
              (uFace.upperHits >= 3 || uFace.baseboardHits >= 3);
            const vStrong =
              vFace.fromPeak &&
              vFace.inlierPasses >= 2 &&
              (vFace.upperHits >= 3 || vFace.baseboardHits >= 3);
            const isRealStructuralWing = du >= 0.45 && dv >= 0.45 && uStrong && vStrong;
            if (!isRealStructuralWing) {
              cellIn[idx] = 1;
              changed = true;
            }
          }
        }
      }
      if (!changed) break;
    }

    // 4. Trace outer boundary using exact arrangement coordinates (u_i, v_j)
    const stride = K + 1;
    const outgoing = new Map<number, DirectedGridEdge[]>();
    const addEdge = (x0: number, y0: number, x1: number, y1: number, dir: number) => {
      const k0 = y0 * stride + x0;
      const k1 = y1 * stride + x1;
      const arr = outgoing.get(k0);
      if (arr) arr.push({ to: k1, dir });
      else outgoing.set(k0, [{ to: k1, dir }]);
    };

    for (let j = 0; j < M; j++) {
      for (let i = 0; i < K; i++) {
        if (cellIn[j * K + i] !== 1) continue;
        if (j === 0 || cellIn[(j - 1) * K + i] === 0) addEdge(i, j, i + 1, j, 0);
        if (i + 1 === K || cellIn[j * K + (i + 1)] === 0) addEdge(i + 1, j, i + 1, j + 1, 1);
        if (j + 1 === M || cellIn[(j + 1) * K + i] === 0) addEdge(i + 1, j + 1, i, j + 1, 2);
        if (i === 0 || cellIn[j * K + (i - 1)] === 0) addEdge(i, j + 1, i, j, 3);
      }
    }

    if (outgoing.size === 0) return [];

    let startKey = Infinity;
    for (const k of outgoing.keys()) {
      if (k < startKey) startKey = k;
    }

    const pts: [number, number][] = [];
    let cur = startKey;
    let prevDir = 0;
    const maxSteps = outgoing.size * 2 + 8;

    for (let step = 0; step < maxSteps; step++) {
      const gx = cur % stride;
      const gy = Math.floor(cur / stride);
      pts.push([uLines[gx].coord, vLines[gy].coord]);

      const nexts = outgoing.get(cur);
      if (!nexts || nexts.length === 0) break;

      let chosenIdx = 0;
      if (nexts.length > 1) {
        const rank = (dir: number) => {
          const turn = (dir - prevDir + 4) % 4;
          if (turn === 3) return 0;
          if (turn === 0) return 1;
          if (turn === 1) return 2;
          return 3;
        };
        let bestRank = 99;
        for (let i = 0; i < nexts.length; i++) {
          const rk = rank(nexts[i].dir);
          if (rk < bestRank) {
            bestRank = rk;
            chosenIdx = i;
          }
        }
      }
      const chosen = nexts.splice(chosenIdx, 1)[0];
      prevDir = chosen.dir;
      cur = chosen.to;
      if (cur === startKey) break;
    }

    let simplified = simplifyOrthogonalLoop(pts, 0.30);
    if (simplified.length < 4) return [];
    if (signedArea2D(simplified) < 0) simplified.reverse();

    simplified = this.snapEdgesToWallPeaks(
      simplified,
      plusUPeaks,
      minusUPeaks,
      plusVPeaks,
      minusVPeaks
    );
    return simplifyOrthogonalLoop(simplified, 0.30);
  }

  private static closeUntraversedDoorwayNecks(
    occ: Uint8Array,
    travCount: Uint16Array,
    cols: number,
    rows: number,
    uMin: number,
    vMin: number,
    cellM: number,
    plusUPeaks: WallPeak[],
    minusUPeaks: WallPeak[],
    plusVPeaks: WallPeak[],
    minusVPeaks: WallPeak[]
  ): void {
    const MAX_DOOR_CELLS = Math.max(3, Math.round(1.40 / cellM));
    const trimFamily = (peaks: WallPeak[], axis: 'u' | 'v', inwardSign: 1 | -1) => {
      const primMin = axis === 'u' ? uMin : vMin;
      const tanMin = axis === 'u' ? vMin : uMin;
      const primLimit = axis === 'u' ? cols : rows;
      const tanLimit = axis === 'u' ? rows : cols;
      const cellIdx = (p: number, t: number) => (axis === 'u' ? t * cols + p : p * cols + t);

      for (const pk of peaks) {
        if (pk.spanM < 0.9 || (pk.inlierPasses < 2 && pk.upperWallHits < 3)) continue;
        const pPeak = Math.max(1, Math.min(primLimit - 2, Math.floor((pk.coord - primMin) / cellM)));
        const tStart = Math.max(1, Math.floor((pk.perpMin - tanMin) / cellM));
        const tEnd = Math.min(tanLimit - 2, Math.ceil((pk.perpMax - tanMin) / cellM));
        const outDir = -inwardSign;

        const span = tEnd - tStart + 1;
        if (span < 6) continue;
        const hasInside = new Uint8Array(span);
        const hasOutside = new Uint8Array(span);

        for (let i = 0; i < span; i++) {
          const t = tStart + i;
          for (let k = 0; k <= 3; k++) {
            const pIn = pPeak + inwardSign * k;
            if (pIn >= 0 && pIn < primLimit && occ[cellIdx(pIn, t)] === 1) {
              hasInside[i] = 1;
              break;
            }
          }
          for (let k = 1; k <= 24; k++) {
            const pOut = pPeak + outDir * k;
            if (pOut < 0 || pOut >= primLimit) break;
            if (occ[cellIdx(pOut, t)] === 1) {
              hasOutside[i] = 1;
              break;
            }
          }
        }

        let i = 0;
        while (i < span) {
          if (hasOutside[i] === 0) {
            i++;
            continue;
          }
          const rStart = i;
          while (i < span && hasOutside[i] === 1) i++;
          const rEnd = i - 1;
          const widthCells = rEnd - rStart + 1;
          const leftBound = rStart > 0 && hasInside[rStart - 1] === 1 && hasOutside[rStart - 1] === 0;
          const rightBound = i < span && hasInside[i] === 1 && hasOutside[i] === 0;

          if (!leftBound || !rightBound || widthCells > MAX_DOOR_CELLS) continue;

          let anyTraversed = false;
          for (let j = rStart; j <= rEnd && !anyTraversed; j++) {
            const t = tStart + j;
            for (let k = 1; k <= 28; k++) {
              const pOut = pPeak + outDir * k;
              if (pOut < 0 || pOut >= primLimit) break;
              if (travCount[cellIdx(pOut, t)] > 0) {
                anyTraversed = true;
                break;
              }
            }
          }
          if (anyTraversed) continue;

          for (let j = rStart; j <= rEnd; j++) {
            const t = tStart + j;
            for (let k = 1; k <= 28; k++) {
              const pOut = pPeak + outDir * k;
              if (pOut < 0 || pOut >= primLimit) break;
              occ[cellIdx(pOut, t)] = 0;
            }
          }
        }
      }
    };

    trimFamily(plusUPeaks, 'u', 1);
    trimFamily(minusUPeaks, 'u', -1);
    trimFamily(plusVPeaks, 'v', 1);
    trimFamily(minusVPeaks, 'v', -1);
  }

  private static fillSmallInteriorHoles(
    occ: Uint8Array,
    cols: number,
    rows: number,
    maxHoleCells: number
  ): void {
    const total = cols * rows;
    const exterior = new Uint8Array(total);
    const queue = new Int32Array(total);
    let head = 0;
    let tail = 0;

    const pushIfZero = (idx: number) => {
      if (occ[idx] === 0 && exterior[idx] === 0) {
        exterior[idx] = 1;
        queue[tail++] = idx;
      }
    };

    for (let c = 0; c < cols; c++) {
      pushIfZero(c);
      pushIfZero((rows - 1) * cols + c);
    }
    for (let r = 0; r < rows; r++) {
      pushIfZero(r * cols);
      pushIfZero(r * cols + cols - 1);
    }

    while (head < tail) {
      const idx = queue[head++];
      const r = Math.floor(idx / cols);
      const c = idx - r * cols;
      if (c > 0) pushIfZero(idx - 1);
      if (c + 1 < cols) pushIfZero(idx + 1);
      if (r > 0) pushIfZero(idx - cols);
      if (r + 1 < rows) pushIfZero(idx + cols);
    }

    const visited = new Uint8Array(total);
    for (let i = 0; i < total; i++) {
      if (occ[i] === 0 && exterior[i] === 0 && visited[i] === 0) {
        const comp: number[] = [];
        let qh = 0;
        let qt = 0;
        visited[i] = 1;
        queue[qt++] = i;
        while (qh < qt) {
          const cur = queue[qh++];
          comp.push(cur);
          const r = Math.floor(cur / cols);
          const c = cur - r * cols;
          const neighbors = [
            c > 0 ? cur - 1 : -1,
            c + 1 < cols ? cur + 1 : -1,
            r > 0 ? cur - cols : -1,
            r + 1 < rows ? cur + cols : -1
          ];
          for (const nb of neighbors) {
            if (nb !== -1 && occ[nb] === 0 && exterior[nb] === 0 && visited[nb] === 0) {
              visited[nb] = 1;
              queue[qt++] = nb;
            }
          }
        }
        if (comp.length <= maxHoleCells) {
          for (const idx of comp) occ[idx] = 1;
        }
      }
    }
  }

  private static keepMainComponent(
    occ: Uint8Array,
    travCount: ArrayLike<number>,
    cols: number,
    rows: number
  ): void {
    const total = cols * rows;
    const compId = new Int32Array(total);
    const queue = new Int32Array(total);
    let bestId = 0;
    let bestTravScore = -1;
    let bestSizeScore = -1;
    let nextId = 1;

    for (let i = 0; i < total; i++) {
      if (occ[i] === 1 && compId[i] === 0) {
        const id = nextId++;
        let qh = 0;
        let qt = 0;
        let trav = 0;
        let size = 0;
        compId[i] = id;
        queue[qt++] = i;

        while (qh < qt) {
          const cur = queue[qh++];
          size++;
          trav += travCount[cur];
          const r = Math.floor(cur / cols);
          const c = cur - r * cols;
          if (c > 0 && occ[cur - 1] === 1 && compId[cur - 1] === 0) {
            compId[cur - 1] = id;
            queue[qt++] = cur - 1;
          }
          if (c + 1 < cols && occ[cur + 1] === 1 && compId[cur + 1] === 0) {
            compId[cur + 1] = id;
            queue[qt++] = cur + 1;
          }
          if (r > 0 && occ[cur - cols] === 1 && compId[cur - cols] === 0) {
            compId[cur - cols] = id;
            queue[qt++] = cur - cols;
          }
          if (r + 1 < rows && occ[cur + cols] === 1 && compId[cur + cols] === 0) {
            compId[cur + cols] = id;
            queue[qt++] = cur + cols;
          }
        }

        if (trav > bestTravScore || (trav === bestTravScore && size > bestSizeScore)) {
          bestTravScore = trav;
          bestSizeScore = size;
          bestId = id;
        }
      }
    }

    if (bestId > 0) {
      for (let i = 0; i < total; i++) {
        if (compId[i] !== bestId) occ[i] = 0;
      }
    }
  }

  private static traceBoundaryLoop(
    occ: Uint8Array,
    cols: number,
    rows: number,
    uMin: number,
    vMin: number,
    cellM: number
  ): [number, number][] {
    const stride = cols + 1;
    const outgoing = new Map<number, DirectedGridEdge[]>();

    const addEdge = (x0: number, y0: number, x1: number, y1: number, dir: number) => {
      const k0 = y0 * stride + x0;
      const k1 = y1 * stride + x1;
      const arr = outgoing.get(k0);
      if (arr) arr.push({ to: k1, dir });
      else outgoing.set(k0, [{ to: k1, dir }]);
    };

    for (let r = 1; r < rows - 1; r++) {
      for (let c = 1; c < cols - 1; c++) {
        if (occ[r * cols + c] !== 1) continue;
        if (occ[(r - 1) * cols + c] === 0) addEdge(c, r, c + 1, r, 0);
        if (occ[r * cols + c + 1] === 0) addEdge(c + 1, r, c + 1, r + 1, 1);
        if (occ[(r + 1) * cols + c] === 0) addEdge(c + 1, r + 1, c, r + 1, 2);
        if (occ[r * cols + c - 1] === 0) addEdge(c, r + 1, c, r, 3);
      }
    }

    if (outgoing.size === 0) return [];

    let startKey = Infinity;
    for (const k of outgoing.keys()) {
      if (k < startKey) startKey = k;
    }

    const pts: [number, number][] = [];
    let cur = startKey;
    let prevDir = 0;
    const maxSteps = outgoing.size * 2 + 8;

    for (let step = 0; step < maxSteps; step++) {
      const gx = cur % stride;
      const gy = Math.floor(cur / stride);
      pts.push([uMin + gx * cellM, vMin + gy * cellM]);

      const nexts = outgoing.get(cur);
      if (!nexts || nexts.length === 0) break;

      let chosenIdx = 0;
      if (nexts.length > 1) {
        const rank = (dir: number) => {
          const turn = (dir - prevDir + 4) % 4;
          if (turn === 3) return 0;
          if (turn === 0) return 1;
          if (turn === 1) return 2;
          return 3;
        };
        let bestRank = 99;
        for (let i = 0; i < nexts.length; i++) {
          const rk = rank(nexts[i].dir);
          if (rk < bestRank) {
            bestRank = rk;
            chosenIdx = i;
          }
        }
      }
      const chosen = nexts.splice(chosenIdx, 1)[0];
      prevDir = chosen.dir;
      cur = chosen.to;
      if (cur === startKey) break;
    }

    return pts;
  }

  private static snapEdgesToWallPeaks(
    pts: [number, number][],
    plusUPeaks: WallPeak[],
    minusUPeaks: WallPeak[],
    plusVPeaks: WallPeak[],
    minusVPeaks: WallPeak[]
  ): [number, number][] {
    const out = pts.map(([u, v]): [number, number] => [u, v]);
    const n = out.length;

    const findBestPeak = (
      peaks: WallPeak[],
      targetCoord: number,
      segPerpMin: number,
      segPerpMax: number
    ): number | null => {
      let bestCoord: number | null = null;
      let bestScore = Infinity;

      for (const pk of peaks) {
        const diff = Math.abs(pk.coord - targetCoord);
        if (diff > 0.30) continue;
        const overlap = Math.min(pk.perpMax, segPerpMax) - Math.max(pk.perpMin, segPerpMin);
        if (overlap < -0.35) continue;
        const score = diff - Math.min(0.18, pk.inlierPasses * 0.03 + pk.weight * 0.002);
        if (score < bestScore) {
          bestScore = score;
          bestCoord = pk.coord;
        }
      }
      return bestCoord;
    };

    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const a = out[i];
      const b = out[j];
      const du = b[0] - a[0];
      const dv = b[1] - a[1];
      const len = Math.hypot(du, dv);
      if (len < 0.05) continue;

      const nu = -dv / len;
      const nv = du / len;

      if (Math.abs(nu) >= Math.abs(nv)) {
        const uCur = (a[0] + b[0]) * 0.5;
        const pMin = Math.min(a[1], b[1]);
        const pMax = Math.max(a[1], b[1]);
        const peaks = nu > 0 ? plusUPeaks : minusUPeaks;
        const snappedU = findBestPeak(peaks, uCur, pMin, pMax);
        if (snappedU !== null) {
          a[0] = snappedU;
          b[0] = snappedU;
        }
      } else {
        const vCur = (a[1] + b[1]) * 0.5;
        const pMin = Math.min(a[0], b[0]);
        const pMax = Math.max(a[0], b[0]);
        const peaks = nv > 0 ? plusVPeaks : minusVPeaks;
        const snappedV = findBestPeak(peaks, vCur, pMin, pMax);
        if (snappedV !== null) {
          a[1] = snappedV;
          b[1] = snappedV;
        }
      }
    }

    return out;
  }

  private static scoreWallSegments(
    orderedUV: [number, number][],
    cornersXZ: [number, number][],
    uvVoxels: UVWallVoxel[],
    ux: number,
    uz: number,
    vx: number,
    vz: number
  ): DetectedWallSegment[] {
    const walls: DetectedWallSegment[] = [];
    const n = orderedUV.length;
    const TUKEY_C = 0.08;

    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const aUV = orderedUV[i];
      const bUV = orderedUV[j];
      const du = bUV[0] - aUV[0];
      const dv = bUV[1] - aUV[1];
      const len = Math.hypot(du, dv);
      if (len < 0.05) continue;

      const tU = du / len;
      const tV = dv / len;
      const nU = -tV;
      const nV = tU;

      const nx = nU * ux + nV * vx;
      const nz = nU * uz + nV * vz;

      let wSum = 0;
      let errSqSum = 0;
      let vpMask = 0;
      let matched = 0;
      const binCount = Math.max(1, Math.ceil(len / 0.2));
      const coveredBins = new Uint8Array(binCount);

      for (let k = 0; k < uvVoxels.length; k++) {
        const wv = uvVoxels[k];
        if (wv.nu * nU + wv.nv * nV < 0.72) continue;
        const relU = wv.u - aUV[0];
        const relV = wv.v - aUV[1];
        const along = relU * tU + relV * tV;
        if (along < -0.08 || along > len + 0.08) continue;
        const perpDist = relU * nU + relV * nV;
        const absPerp = Math.abs(perpDist);
        if (absPerp >= TUKEY_C) continue;

        const rNorm = absPerp / TUKEY_C;
        const tukeyW = wv.weight * (1 - rNorm * rNorm) * (1 - rNorm * rNorm);
        if (tukeyW <= 0) continue;

        matched++;
        wSum += tukeyW;
        errSqSum += tukeyW * perpDist * perpDist;
        vpMask = (vpMask | wv.viewpointMask) >>> 0;

        const bin = Math.min(binCount - 1, Math.max(0, Math.floor(along / 0.2)));
        coveredBins[bin] = 1;
      }

      let covered = 0;
      for (let b = 0; b < binCount; b++) {
        if (coveredBins[b] === 1) covered++;
      }

      const coveragePct = round1((covered / binCount) * 100);
      const passCount = popcount32(vpMask);
      const rawRmsCm = matched >= 3 && wSum > 0 ? Math.sqrt(errSqSum / wSum) * 100 : 9.9;
      const sigmaCm =
        matched >= 3 && wSum > 0
          ? round2(rawRmsCm / Math.sqrt(Math.max(1, passCount / 2)))
          : 9.9;

      let confidence: WallConfidenceLevel = 'low';
      if (coveragePct >= 45 && passCount >= 3 && sigmaCm <= 2.0) {
        confidence = 'good';
      } else if (coveragePct >= 28 && passCount >= 2 && sigmaCm <= 3.5) {
        confidence = 'medium';
      }

      walls.push({
        index: walls.length,
        p1: cornersXZ[i],
        p2: cornersXZ[j],
        normal: [round3(nx), round3(nz)],
        lengthM: round2(len),
        sigmaCm,
        passCount,
        coveragePct,
        confidence
      });
    }

    return walls;
  }
}
