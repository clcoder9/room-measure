import { ENABLE_AUTO_OPENINGS, ENABLE_CEILING_AND_VOLUME } from '../config/features';
import type { DepthFramePayload, SerializedPlaneInput } from './ScanTypes';

export const VOXEL_SIZE = 0.05;
export const FREE_CELL_SIZE = 0.08;
export const PASS_CELL_SIZE = 0.12;
export const MAX_VOXELS = 60_000;
export const MAX_FREE_CELLS = 65_000;
export const MAX_PASS_CELLS = 45_000;
export const MAX_SOLID_DEPTH_M = 3.60;
export const SHOOT_THROUGH_DEPTH_M = 4.20;

const GRID_COLS = 64;
const GRID_ROWS = 48;
const GRID_UV_MIN = 0.04;
const GRID_UV_MAX = 0.96;

const OUT_OF_FOV = -1;
const TRANSITION_BAND = -2;
const HOLE = 0;
const SHOOT_THROUGH = 999;

export interface VoxelCell {
  kx: number;
  ky: number;
  kz: number;
  hits: number;
  wSumX: number;
  wSumY: number;
  wSumZ: number;
  sumNx: number;
  sumNy: number;
  sumNz: number;
  sumWeight: number;
  viewpointMask: number;
  clearMask: number;
  logOdds: number;
  isBaseboard: boolean;
}

export interface FreeCell {
  kx: number;
  kz: number;
  traversed: boolean;
  floorHits: number;
  floorPassMask: number;
  band0Hits: number;
  band0PassMask: number;
  band1Hits: number;
  band1PassMask: number;
  band2Hits: number;
  band2PassMask: number;
}

function hashVoxelKey(kx: number, ky: number, kz: number): number {
  return ((kx + 2048) * 4096 + (ky + 2048)) * 4096 + (kz + 2048);
}

function hashFreeKey(kx: number, kz: number): number {
  return (kx + 4096) * 8192 + (kz + 4096);
}

function isValidFreeCoord(kx: number, kz: number): boolean {
  return kx >= -4096 && kx <= 4095 && kz >= -4096 && kz <= 4095;
}

export function popcount32(n: number): number {
  let v = n >>> 0;
  v = v - ((v >>> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

export class VoxelGrid {
  private voxels = new Map<number, VoxelCell>();
  private freeCells = new Map<number, FreeCell>();
  private passCells = new Map<number, number>();
  private ceilingSeamBins = new Map<number, number>();
  private latestPlanes: SerializedPlaneInput[] = [];
  private trackedPlanes = new Map<number, { plane: SerializedPlaneInput; lastSeenFrame: number }>();
  private cameraPathXZ: number[] = [];

  private passKeyToBit = new Map<number, number>();
  private nextPassBitIdx = 0;
  private currentBucketKey: number | null = null;
  private currentBucketFrames = 0;

  private frameCount = 0;
  private rejectedHallucinationFrames = 0;
  private globalViewpointMask = 0;
  private latestCamPos: [number, number, number] = [0, 1.4, 0];
  private lastEstimatedFloorY: number | null = null;

  // Scratch buffers for 64x48 grid unprojection (zero per-frame allocations)
  private gridD = new Float32Array(GRID_COLS * GRID_ROWS);
  private gridVx = new Float32Array(GRID_COLS * GRID_ROWS);
  private gridVy = new Float32Array(GRID_COLS * GRID_ROWS);
  private gridVz = new Float32Array(GRID_COLS * GRID_ROWS);
  private gridValid = new Uint8Array(GRID_COLS * GRID_ROWS);
  private gridWorldX = new Float32Array(GRID_COLS * GRID_ROWS);
  private gridWorldY = new Float32Array(GRID_COLS * GRID_ROWS);
  private gridWorldZ = new Float32Array(GRID_COLS * GRID_ROWS);
  private gridWorldNx = new Float32Array(GRID_COLS * GRID_ROWS);
  private gridWorldNy = new Float32Array(GRID_COLS * GRID_ROWS);
  private gridWorldNz = new Float32Array(GRID_COLS * GRID_ROWS);
  private gridWeight = new Float32Array(GRID_COLS * GRID_ROWS);

  // Per-frame column baseboard candidates
  private colHasCrease = new Uint8Array(GRID_COLS);
  private colCreaseX = new Float32Array(GRID_COLS);
  private colCreaseY = new Float32Array(GRID_COLS);
  private colCreaseZ = new Float32Array(GRID_COLS);
  private colCreaseNx = new Float32Array(GRID_COLS);
  private colCreaseNy = new Float32Array(GRID_COLS);
  private colCreaseNz = new Float32Array(GRID_COLS);
  private colCreaseW = new Float32Array(GRID_COLS);

  public reset(): void {
    this.voxels.clear();
    this.freeCells.clear();
    this.passCells.clear();
    this.ceilingSeamBins.clear();
    this.latestPlanes = [];
    this.trackedPlanes.clear();
    this.cameraPathXZ = [];
    this.passKeyToBit.clear();
    this.nextPassBitIdx = 0;
    this.currentBucketKey = null;
    this.currentBucketFrames = 0;
    this.frameCount = 0;
    this.rejectedHallucinationFrames = 0;
    this.globalViewpointMask = 0;
    this.latestCamPos = [0, 1.4, 0];
    this.lastEstimatedFloorY = null;
  }

  public getFrameCount(): number {
    return this.frameCount;
  }

  public getRejectedFrames(): number {
    return this.rejectedHallucinationFrames;
  }

  public getVoxelCount(): number {
    return this.voxels.size;
  }

  public getDistinctViewpoints(): number {
    return popcount32(this.globalViewpointMask);
  }

  public getLatestCamPos(): [number, number, number] {
    return this.latestCamPos;
  }

  public setEstimatedFloorY(y: number | null): void {
    this.lastEstimatedFloorY = y;
  }

  public getEstimatedFloorY(): number | null {
    return this.lastEstimatedFloorY;
  }

  public getVoxels(): IterableIterator<VoxelCell> {
    return this.voxels.values();
  }

  public getFreeCells(): IterableIterator<FreeCell> {
    return this.freeCells.values();
  }

  public getFreeCellAtWorld(x: number, z: number): FreeCell | undefined {
    const kx = Math.floor(x / FREE_CELL_SIZE);
    const kz = Math.floor(z / FREE_CELL_SIZE);
    if (!isValidFreeCoord(kx, kz)) return undefined;
    return this.freeCells.get(hashFreeKey(kx, kz));
  }

  public getPassThroughHits(x: number, y: number, z: number): number {
    if (!ENABLE_AUTO_OPENINGS) return 0;
    const kx = Math.floor(x / PASS_CELL_SIZE);
    const ky = Math.floor(y / PASS_CELL_SIZE);
    const kz = Math.floor(z / PASS_CELL_SIZE);
    if (kx < -2048 || kx > 2047 || ky < -2047 || ky > 2046 || kz < -2048 || kz > 2047) {
      return 0;
    }
    const c = this.passCells.get(hashVoxelKey(kx, ky, kz)) ?? 0;
    const up = this.passCells.get(hashVoxelKey(kx, ky + 1, kz)) ?? 0;
    const dn = this.passCells.get(hashVoxelKey(kx, ky - 1, kz)) ?? 0;
    return Math.max(c, up, dn);
  }

  public getCeilingSeamBins(): Map<number, number> {
    return this.ceilingSeamBins;
  }

  public getLatestPlanes(): SerializedPlaneInput[] {
    return this.latestPlanes;
  }

  public getTrackedPlanes(): SerializedPlaneInput[] {
    if (this.trackedPlanes.size > 0) {
      return Array.from(this.trackedPlanes.values()).map((e) => e.plane);
    }
    return this.latestPlanes;
  }

  public getCameraPathXZArray(): Float32Array {
    return new Float32Array(this.cameraPathXZ);
  }

  private computePassBucket(
    pos: [number, number, number],
    forward: [number, number, number]
  ): { vpBit: number; bucketDamp: number } {
    const yaw = Math.atan2(forward[0], forward[2]); // [-pi, pi]
    const normYaw = ((yaw + Math.PI) / (2 * Math.PI)) * 12; // 30 deg sectors
    const yawSector = Math.max(0, Math.min(11, Math.floor(normYaw)));

    const px = Math.floor(pos[0] / 0.45);
    const pz = Math.floor(pos[2] / 0.45);
    const bucketKey = ((px + 1024) * 2048 + (pz + 1024)) * 16 + yawSector;

    if (bucketKey === this.currentBucketKey) {
      this.currentBucketFrames++;
    } else {
      this.currentBucketKey = bucketKey;
      this.currentBucketFrames = 0;
    }

    let bitIdx = this.passKeyToBit.get(bucketKey);
    if (bitIdx === undefined) {
      if (this.nextPassBitIdx < 32) {
        bitIdx = this.nextPassBitIdx++;
      } else {
        bitIdx = (((px * 73856093) ^ (pz * 19349663) ^ (yawSector * 83492791)) >>> 0) & 31;
      }
      this.passKeyToBit.set(bucketKey, bitIdx);
    }

    const vpBit = (1 << bitIdx) >>> 0;
    const bucketDamp = 1 / (1 + 0.35 * this.currentBucketFrames);
    return { vpBit, bucketDamp };
  }

  private getOrCreateFreeCell(kx: number, kz: number): FreeCell | undefined {
    if (!isValidFreeCoord(kx, kz)) return undefined;
    const key = hashFreeKey(kx, kz);
    let cell = this.freeCells.get(key);
    if (!cell) {
      if (this.freeCells.size >= MAX_FREE_CELLS) {
        return undefined;
      }
      cell = {
        kx,
        kz,
        traversed: false,
        floorHits: 0,
        floorPassMask: 0,
        band0Hits: 0,
        band0PassMask: 0,
        band1Hits: 0,
        band1PassMask: 0,
        band2Hits: 0,
        band2PassMask: 0
      };
      this.freeCells.set(key, cell);
    }
    return cell;
  }

  private recordTrajectory(camX: number, camZ: number, vpBit: number): void {
    const n = this.cameraPathXZ.length;
    if (n >= 2) {
      const lx = this.cameraPathXZ[n - 2];
      const lz = this.cameraPathXZ[n - 1];
      if (Math.hypot(camX - lx, camZ - lz) < 0.10) {
        return;
      }
    }
    this.cameraPathXZ.push(camX, camZ);

    // Mark 25cm disk around camera XZ as traversed free space
    const ckx = Math.floor(camX / FREE_CELL_SIZE);
    const ckz = Math.floor(camZ / FREE_CELL_SIZE);
    for (let dz = -3; dz <= 3; dz++) {
      for (let dx = -3; dx <= 3; dx++) {
        if (dx * dx + dz * dz > 10) continue;
        const cell = this.getOrCreateFreeCell(ckx + dx, ckz + dz);
        if (cell) {
          cell.traversed = true;
          cell.floorHits = Math.max(cell.floorHits, 2);
          cell.floorPassMask = (cell.floorPassMask | vpBit) >>> 0;
          cell.band0Hits = Math.max(cell.band0Hits, 2);
          cell.band0PassMask = (cell.band0PassMask | vpBit) >>> 0;
        }
      }
    }
  }

  public ingestFrame(payload: DepthFramePayload): void {
    this.frameCount++;
    this.latestCamPos = payload.cameraPos;
    this.latestPlanes = payload.planes;
    for (const p of payload.planes) {
      if (p.id !== undefined) {
        this.trackedPlanes.set(p.id, { plane: p, lastSeenFrame: this.frameCount });
      }
    }
    if (this.trackedPlanes.size > 24) {
      for (const [id, entry] of this.trackedPlanes) {
        if (this.frameCount - entry.lastSeenFrame > 120) {
          this.trackedPlanes.delete(id);
        }
      }
    }

    const { vpBit, bucketDamp } = this.computePassBucket(payload.cameraPos, payload.cameraForward);
    this.globalViewpointMask = (this.globalViewpointMask | vpBit) >>> 0;
    this.recordTrajectory(payload.cameraPos[0], payload.cameraPos[2], vpBit);

    const { width, height, rawValueToMeters, isFloat32 } = payload;
    if (width <= 0 || height <= 0 || payload.depthBuffer.byteLength === 0) {
      return;
    }

    const typed = isFloat32
      ? new Float32Array(payload.depthBuffer)
      : new Uint16Array(payload.depthBuffer);

    const M = payload.normDepthFromNormView;
    const P = payload.projMatrix;
    const W = payload.viewToWorld;
    const p0 = Math.abs(P[0]) > 1e-6 ? P[0] : 1;
    const p5 = Math.abs(P[5]) > 1e-6 ? P[5] : 1;
    const p8 = P[8] ?? 0;
    const p9 = P[9] ?? 0;

    this.gridValid.fill(0);

    let validCount = 0;
    let sumD = 0;
    let sumDSq = 0;

    // 1. Sample 64x48 grid & unproject into view space
    for (let r = 0; r < GRID_ROWS; r++) {
      const v = GRID_UV_MIN + (r / (GRID_ROWS - 1)) * (GRID_UV_MAX - GRID_UV_MIN);
      const ndcY = 1 - 2 * v;
      for (let c = 0; c < GRID_COLS; c++) {
        const u = GRID_UV_MIN + (c / (GRID_COLS - 1)) * (GRID_UV_MAX - GRID_UV_MIN);
        const idx = r * GRID_COLS + c;

        const du = M[0] * u + M[4] * v + M[12];
        const dv = M[1] * u + M[5] * v + M[13];
        if (du < 0 || du >= 1 || dv < 0 || dv >= 1) {
          this.gridD[idx] = OUT_OF_FOV;
          continue;
        }

        const col = Math.min(width - 1, Math.max(0, Math.floor(du * width)));
        const row = Math.min(height - 1, Math.max(0, Math.floor(dv * height)));
        const raw = typed[row * width + col];
        const d = raw * rawValueToMeters;

        if (!Number.isFinite(d) || d < 0.25) {
          this.gridD[idx] = HOLE;
          continue;
        }
        if (d > SHOOT_THROUGH_DEPTH_M) {
          this.gridD[idx] = SHOOT_THROUGH;
          continue;
        }
        if (d > MAX_SOLID_DEPTH_M) {
          this.gridD[idx] = TRANSITION_BAND;
          continue;
        }

        validCount++;
        sumD += d;
        sumDSq += d * d;

        this.gridD[idx] = d;
        const ndcX = 2 * u - 1;
        this.gridVx[idx] = (d * (ndcX + p8)) / p0;
        this.gridVy[idx] = (d * (ndcY + p9)) / p5;
        this.gridVz[idx] = -d;
      }
    }

    // Reject monocular smooth-depth flat-sheet hallucinations unless confirmed by hit-test
    if (validCount >= 900) {
      const meanD = sumD / validCount;
      const varianceD = Math.max(0, sumDSq / validCount - meanD * meanD);
      const stdD = Math.sqrt(varianceD);
      if (stdD < 0.007 * meanD) {
        const hitConfirmed =
          payload.hitTestDistM != null && Math.abs(payload.hitTestDistM - meanD) <= 0.25;
        if (!hitConfirmed) {
          this.rejectedHallucinationFrames++;
          return;
        }
      }
    }

    // Check center ROI contradiction against XRHitTest (window glass reflection gate)
    let suppressCenterGlassRoi = false;
    if (payload.hitTestDistM != null) {
      const cr = Math.floor(GRID_ROWS * 0.5);
      const cc = Math.floor(GRID_COLS * 0.5);
      const cIdx = cr * GRID_COLS + cc;
      const dCenter = this.gridD[cIdx];
      if (dCenter >= 0.30 && dCenter <= 1.60 && payload.hitTestDistM > dCenter + 1.80) {
        const dL = this.gridD[cIdx - 1];
        const dR = this.gridD[cIdx + 1];
        const dU = this.gridD[cIdx - GRID_COLS];
        const dD = this.gridD[cIdx + GRID_COLS];
        if (
          dL >= 0.25 && dL <= MAX_SOLID_DEPTH_M &&
          dR >= 0.25 && dR <= MAX_SOLID_DEPTH_M &&
          dU >= 0.25 && dU <= MAX_SOLID_DEPTH_M &&
          dD >= 0.25 && dD <= MAX_SOLID_DEPTH_M
        ) {
          const curv = Math.max(
            Math.abs(dL - 2 * dCenter + dR),
            Math.abs(dU - 2 * dCenter + dD)
          );
          if (curv > 0.02 * dCenter) {
            suppressCenterGlassRoi = true;
          }
        }
      }
    }

    const refFloorY = this.lastEstimatedFloorY ?? payload.cameraPos[1] - 1.30;
    const camX = payload.cameraPos[0];
    const camY = payload.cameraPos[1];
    const camZ = payload.cameraPos[2];

    const rRoiMin = Math.floor(GRID_ROWS * 0.38);
    const rRoiMax = Math.ceil(GRID_ROWS * 0.62);
    const cRoiMin = Math.floor(GRID_COLS * 0.38);
    const cRoiMax = Math.ceil(GRID_COLS * 0.62);

    // 2. Edge-discontinuity + 2nd-order linearity/planarity gate + inverse-variance voxel insertion
    for (let r = 1; r < GRID_ROWS - 1; r++) {
      for (let c = 1; c < GRID_COLS - 1; c++) {
        if (
          suppressCenterGlassRoi &&
          r >= rRoiMin && r <= rRoiMax &&
          c >= cRoiMin && c <= cRoiMax
        ) {
          continue;
        }

        const idx = r * GRID_COLS + c;
        const d = this.gridD[idx];
        if (d < 0.25 || d > MAX_SOLID_DEPTH_M) continue;

        const idxL = idx - 1;
        const idxR = idx + 1;
        const idxU = idx - GRID_COLS;
        const idxD = idx + GRID_COLS;

        const dL = this.gridD[idxL];
        const dR = this.gridD[idxR];
        const dU = this.gridD[idxU];
        const dD = this.gridD[idxD];

        if (
          dL < 0.25 || dL > MAX_SOLID_DEPTH_M ||
          dR < 0.25 || dR > MAX_SOLID_DEPTH_M ||
          dU < 0.25 || dU > MAX_SOLID_DEPTH_M ||
          dD < 0.25 || dD > MAX_SOLID_DEPTH_M
        ) {
          continue;
        }

        const maxDiff = Math.max(
          Math.abs(d - dL),
          Math.abs(d - dR),
          Math.abs(d - dU),
          Math.abs(d - dD)
        );
        if (maxDiff > 0.075 * d) continue;

        // Second-order view-space linearity check (curvH, curvV)
        const xv = this.gridVx[idx];
        const yv = this.gridVy[idx];
        const zv = this.gridVz[idx];
        const curvH = Math.hypot(
          this.gridVx[idxL] - 2 * xv + this.gridVx[idxR],
          this.gridVy[idxL] - 2 * yv + this.gridVy[idxR],
          this.gridVz[idxL] - 2 * zv + this.gridVz[idxR]
        );
        const curvV = Math.hypot(
          this.gridVx[idxU] - 2 * xv + this.gridVx[idxD],
          this.gridVy[idxU] - 2 * yv + this.gridVy[idxD],
          this.gridVz[idxU] - 2 * zv + this.gridVz[idxD]
        );
        const maxCurv = Math.max(curvH, curvV);
        if (maxCurv > 0.03 * d) continue;

        const dxR = this.gridVx[idxR] - this.gridVx[idxL];
        const dyR = this.gridVy[idxR] - this.gridVy[idxL];
        const dzR = this.gridVz[idxR] - this.gridVz[idxL];

        const dxU = this.gridVx[idxU] - this.gridVx[idxD];
        const dyU = this.gridVy[idxU] - this.gridVy[idxD];
        const dzU = this.gridVz[idxU] - this.gridVz[idxD];

        let nxV = dyR * dzU - dzR * dyU;
        let nyV = dzR * dxU - dxR * dzU;
        let nzV = dxR * dyU - dyR * dxU;
        const nLen = Math.hypot(nxV, nyV, nzV);
        if (nLen < 1e-6) continue;
        nxV /= nLen;
        nyV /= nLen;
        nzV /= nLen;

        if (nzV < 0) {
          nxV = -nxV;
          nyV = -nyV;
          nzV = -nzV;
        }
        if (nzV < 0.30) continue;

        const xw = W[0] * xv + W[4] * yv + W[8] * zv + W[12];
        const yw = W[1] * xv + W[5] * yv + W[9] * zv + W[13];
        const zw = W[2] * xv + W[6] * yv + W[10] * zv + W[14];

        let nxw = W[0] * nxV + W[4] * nyV + W[8] * nzV;
        let nyw = W[1] * nxV + W[5] * nyV + W[9] * nzV;
        let nzw = W[2] * nxV + W[6] * nyV + W[10] * nzV;
        const wnLen = Math.hypot(nxw, nyw, nzw) || 1;
        nxw /= wnLen;
        nyw /= wnLen;
        nzw /= wnLen;

        const distNorm = d / 1.5;
        const distWeight = 1 / Math.pow(1 + distNorm * distNorm, 2);
        const planarityFactor = Math.max(0.25, 1 - maxCurv / (0.03 * d));
        const weight = nzV * distWeight * planarityFactor * bucketDamp;

        this.gridValid[idx] = 1;
        this.gridWorldX[idx] = xw;
        this.gridWorldY[idx] = yw;
        this.gridWorldZ[idx] = zw;
        this.gridWorldNx[idx] = nxw;
        this.gridWorldNy[idx] = nyw;
        this.gridWorldNz[idx] = nzw;
        this.gridWeight[idx] = weight;

        this.insertVoxel(xw, yw, zw, nxw, nyw, nzw, weight, vpBit, false);

        // Direct floor hit marks verified interior floor cell
        if (Math.abs(yw - refFloorY) <= 0.085 && nyw > 0.70) {
          const fkx = Math.floor(xw / FREE_CELL_SIZE);
          const fkz = Math.floor(zw / FREE_CELL_SIZE);
          const cell = this.getOrCreateFreeCell(fkx, fkz);
          if (cell) {
            cell.floorHits++;
            cell.floorPassMask = (cell.floorPassMask | vpBit) >>> 0;
            cell.band0Hits++;
            cell.band0PassMask = (cell.band0PassMask | vpBit) >>> 0;
          }
        }
      }
    }

    // 2b. Floor-Wall Baseboard Crease Detector
    this.colHasCrease.fill(0);
    for (let c = 2; c < GRID_COLS - 2; c++) {
      let lastFloorRow = -1;
      for (let r = GRID_ROWS - 2; r >= 2; r--) {
        const idx = r * GRID_COLS + c;
        if (this.gridValid[idx] !== 1) continue;

        const yw = this.gridWorldY[idx];
        const nyw = this.gridWorldNy[idx];
        const isFloorPx = Math.abs(yw - refFloorY) <= 0.09 && nyw > 0.68;
        if (isFloorPx) {
          lastFloorRow = r;
          continue;
        }

        if (lastFloorRow !== -1 && lastFloorRow - r >= 1 && lastFloorRow - r <= 4) {
          const fIdx = lastFloorRow * GRID_COLS + c;
          const hAbove = yw - refFloorY;
          if (hAbove >= 0.04 && hAbove <= 0.42 && nyw < 0.45) {
            const xw = this.gridWorldX[idx];
            const zw = this.gridWorldZ[idx];
            const horizDist = Math.hypot(xw - this.gridWorldX[fIdx], zw - this.gridWorldZ[fIdx]);
            if (horizDist <= 0.14) {
              this.colHasCrease[c] = 1;
              this.colCreaseX[c] = xw;
              this.colCreaseY[c] = yw;
              this.colCreaseZ[c] = zw;
              this.colCreaseNx[c] = this.gridWorldNx[idx];
              this.colCreaseNy[c] = nyw;
              this.colCreaseNz[c] = this.gridWorldNz[idx];
              this.colCreaseW[c] = this.gridWeight[idx];
              break;
            }
          }
        }
      }
    }

    for (let c = 2; c < GRID_COLS - 2; c++) {
      if (this.colHasCrease[c] !== 1) continue;
      const xw = this.colCreaseX[c];
      const yw = this.colCreaseY[c];
      const zw = this.colCreaseZ[c];
      const nyw = this.colCreaseNy[c];

      let nxB = 0;
      let nzB = 0;
      if (Math.abs(nyw) < 0.35) {
        const hLen = Math.hypot(this.colCreaseNx[c], this.colCreaseNz[c]);
        if (hLen > 0.2) {
          nxB = this.colCreaseNx[c] / hLen;
          nzB = this.colCreaseNz[c] / hLen;
        }
      }

      if (nxB === 0 && nzB === 0) {
        // Estimate horizontal tangent from neighboring columns' crease points
        const hasL = this.colHasCrease[c - 1] === 1;
        const hasR = this.colHasCrease[c + 1] === 1;
        let tx = 0;
        let tz = 0;
        if (hasL && hasR) {
          tx = this.colCreaseX[c + 1] - this.colCreaseX[c - 1];
          tz = this.colCreaseZ[c + 1] - this.colCreaseZ[c - 1];
        } else if (hasR) {
          tx = this.colCreaseX[c + 1] - xw;
          tz = this.colCreaseZ[c + 1] - zw;
        } else if (hasL) {
          tx = xw - this.colCreaseX[c - 1];
          tz = zw - this.colCreaseZ[c - 1];
        }
        const tLen = Math.hypot(tx, tz);
        if (tLen >= 0.02 && tLen <= 0.35) {
          nxB = -tz / tLen;
          nzB = tx / tLen;
          // Orient toward camera
          if (nxB * (camX - xw) + nzB * (camZ - zw) < 0) {
            nxB = -nxB;
            nzB = -nzB;
          }
        } else {
          // Isolated fallback: horizontal vector toward camera
          const cx = camX - xw;
          const cz = camZ - zw;
          const cLen = Math.hypot(cx, cz) || 1;
          nxB = cx / cLen;
          nzB = cz / cLen;
        }
      }

      this.insertVoxel(xw, yw, zw, nxB, 0, nzB, this.colCreaseW[c] * 1.6, vpBit, true);
    }

    // 3. Optional wall-ceiling seam detector (disabled in Pure 2D Floor Plan Mode)
    if (ENABLE_CEILING_AND_VOLUME) {
      for (let c = 4; c < GRID_COLS - 4; c++) {
        let runLen = 0;
        let runTopRow = -1;
        for (let r = GRID_ROWS - 5; r >= 5; r--) {
          const idx = r * GRID_COLS + c;
          const isWallPx = this.gridValid[idx] === 1 && Math.abs(this.gridWorldNy[idx]) < 0.35;
          if (isWallPx) {
            runLen++;
            runTopRow = r;
          } else {
            if (runLen >= 4 && runTopRow >= 5) {
              const above1 = (runTopRow - 1) * GRID_COLS + c;
              const above2 = (runTopRow - 2) * GRID_COLS + c;
              const above3 = (runTopRow - 3) * GRID_COLS + c;
              const topIdx = runTopRow * GRID_COLS + c;
              const topY = this.gridWorldY[topIdx];
              const aboveIsCeilingOrHole =
                this.gridD[above2] === HOLE ||
                this.gridD[above3] === HOLE ||
                (this.gridValid[above2] === 1 && this.gridWorldNy[above2] < -0.70) ||
                (this.gridValid[above3] === 1 && this.gridWorldNy[above3] < -0.70);

              if (aboveIsCeilingOrHole) {
                const above1Y =
                  W[1] * this.gridVx[above1] +
                  W[5] * this.gridVy[above1] +
                  W[9] * this.gridVz[above1] +
                  W[13];
                const stepY = above1Y - topY;
                const seamY = stepY > 0 && stepY < 0.25 ? above1Y + 0.5 * stepY : above1Y;
                if (seamY > refFloorY + 1.85 && seamY < refFloorY + 4.0) {
                  const bin = Math.round(seamY / 0.02);
                  this.ceilingSeamBins.set(bin, (this.ceilingSeamBins.get(bin) ?? 0) + 1);
                }
              }
            }
            runLen = 0;
            runTopRow = -1;
          }
        }
      }
    }

    // 4. 3-Band Free-Space Carving + 3D Ray-Through Voxel Decay
    const minBand0Y = refFloorY - 0.06;
    const maxBand0Y = refFloorY + 0.50;
    const maxBand1Y = refFloorY + 1.15;
    const maxBand2Y = refFloorY + 2.35;

    for (let r = 1; r < GRID_ROWS - 1; r += 2) {
      for (let c = 1; c < GRID_COLS - 1; c += 2) {
        const idx = r * GRID_COLS + c;
        const d = this.gridD[idx];
        if (d < 0.32 || d > MAX_SOLID_DEPTH_M) continue;

        const xv = this.gridVx[idx];
        const yv = this.gridVy[idx];
        const zv = this.gridVz[idx];
        const wx = W[0] * xv + W[4] * yv + W[8] * zv + W[12];
        const wy = W[1] * xv + W[5] * yv + W[9] * zv + W[13];
        const wz = W[2] * xv + W[6] * yv + W[10] * zv + W[14];

        const dx = wx - camX;
        const dy = wy - camY;
        const dz = wz - camZ;
        const rayLen = Math.hypot(dx, dy, dz);
        if (rayLen < 0.32) continue;
        const invRay = 1 / rayLen;
        const dirX = dx * invRay;
        const dirY = dy * invRay;
        const dirZ = dz * invRay;
        // Allow steep downward floor/baseboard rays up to ~74 deg pitch
        if (Math.abs(dirY) > 0.96) continue;

        const maxT = rayLen - 0.08;
        const decayMaxT = rayLen - 0.18;

        for (let t = 0.25; t <= maxT; t += FREE_CELL_SIZE) {
          const yt = camY + dirY * t;
          if (yt < minBand0Y || yt > maxBand2Y) continue;
          const xt = camX + dirX * t;
          const zt = camZ + dirZ * t;
          const kx = Math.floor(xt / FREE_CELL_SIZE);
          const kz = Math.floor(zt / FREE_CELL_SIZE);
          const cell = this.getOrCreateFreeCell(kx, kz);
          if (cell) {
            if (yt <= maxBand0Y) {
              cell.band0Hits++;
              cell.band0PassMask = (cell.band0PassMask | vpBit) >>> 0;
            } else if (yt <= maxBand1Y) {
              cell.band1Hits++;
              cell.band1PassMask = (cell.band1PassMask | vpBit) >>> 0;
            } else {
              cell.band2Hits++;
              cell.band2PassMask = (cell.band2PassMask | vpBit) >>> 0;
            }
          }

          // Ray-through log-odds decay on voxels strictly in front of the solid hit
          if (t <= decayMaxT) {
            const vkx = Math.floor(xt / VOXEL_SIZE);
            const vky = Math.floor(yt / VOXEL_SIZE);
            const vkz = Math.floor(zt / VOXEL_SIZE);
            if (
              vkx >= -2048 && vkx <= 2047 &&
              vky >= -2048 && vky <= 2047 &&
              vkz >= -2048 && vkz <= 2047
            ) {
              const vkey = hashVoxelKey(vkx, vky, vkz);
              const existing = this.voxels.get(vkey);
              if (existing && existing.viewpointMask !== vpBit) {
                existing.clearMask = (existing.clearMask | vpBit) >>> 0;
                existing.logOdds -= 0.65 * bucketDamp;
                const clearPasses = popcount32(existing.clearMask);
                const hitPasses = popcount32(existing.viewpointMask);
                if (clearPasses >= hitPasses + 1 || (clearPasses >= 2 && existing.logOdds <= 0)) {
                  this.voxels.delete(vkey);
                }
              }
            }
          }
        }
      }
    }

    // 5. Optional 3D ray pass-through marching (disabled when auto openings are off)
    if (ENABLE_AUTO_OPENINGS) {
      const minPassY = refFloorY + 0.05;
      const maxPassY = refFloorY + 2.65;
      for (let r = 1; r < GRID_ROWS - 1; r += 3) {
        const v = GRID_UV_MIN + (r / (GRID_ROWS - 1)) * (GRID_UV_MAX - GRID_UV_MIN);
        const ndcY = 1 - 2 * v;
        for (let c = 1; c < GRID_COLS - 1; c += 3) {
          const idx = r * GRID_COLS + c;
          const d = this.gridD[idx];
          if (d < 0.45) continue;
          const isShootThrough = d === SHOOT_THROUGH;
          if (!isShootThrough && d > MAX_SOLID_DEPTH_M) continue;

          const u = GRID_UV_MIN + (c / (GRID_COLS - 1)) * (GRID_UV_MAX - GRID_UV_MIN);
          const ndcX = 2 * u - 1;
          const vx1 = (ndcX + p8) / p0;
          const vy1 = (ndcY + p9) / p5;
          const vz1 = -1;

          const dx = W[0] * vx1 + W[4] * vy1 + W[8] * vz1;
          const dy = W[1] * vx1 + W[5] * vy1 + W[9] * vz1;
          const dz = W[2] * vx1 + W[6] * vy1 + W[10] * vz1;
          const dirLen = Math.hypot(dx, dy, dz);
          if (dirLen < 1e-6) continue;
          const invLen = 1 / dirLen;
          const dirX = dx * invLen;
          const dirY = dy * invLen;
          const dirZ = dz * invLen;
          if (Math.abs(dirY) >= 0.65) continue;

          let maxT = 6.2;
          if (!isShootThrough) {
            const xv = this.gridVx[idx];
            const yv = this.gridVy[idx];
            const zv = this.gridVz[idx];
            const wx = W[0] * xv + W[4] * yv + W[8] * zv + W[12];
            const wy = W[1] * xv + W[5] * yv + W[9] * zv + W[13];
            const wz = W[2] * xv + W[6] * yv + W[10] * zv + W[14];
            maxT = Math.hypot(wx - camX, wy - camY, wz - camZ) - 0.18;
          }
          if (maxT < 0.45) continue;

          for (let t = 0.40; t <= maxT; t += PASS_CELL_SIZE) {
            const yt = camY + dirY * t;
            if (yt < minPassY || yt > maxPassY) continue;
            const xt = camX + dirX * t;
            const zt = camZ + dirZ * t;
            const pkx = Math.floor(xt / PASS_CELL_SIZE);
            const pky = Math.floor(yt / PASS_CELL_SIZE);
            const pkz = Math.floor(zt / PASS_CELL_SIZE);
            if (pkx < -2048 || pkx > 2047 || pky < -2047 || pky > 2046 || pkz < -2048 || pkz > 2047) {
              continue;
            }
            const pkey = hashVoxelKey(pkx, pky, pkz);
            const curHits = this.passCells.get(pkey);
            if (curHits !== undefined) {
              if (curHits < 65535) this.passCells.set(pkey, curHits + 1);
            } else {
              if (this.passCells.size >= MAX_PASS_CELLS) {
                this.pruneWeakPassCells();
              }
              if (this.passCells.size < MAX_PASS_CELLS) {
                this.passCells.set(pkey, 1);
              }
            }
          }
        }
      }
    }
  }

  private pruneWeakVoxels(): void {
    let freed = 0;
    for (const [k, v] of this.voxels) {
      if (v.hits <= 1 && !v.isBaseboard) {
        this.voxels.delete(k);
        freed++;
        if (freed >= 12_000) break;
      }
    }
    if (freed < 2_000) {
      for (const [k, v] of this.voxels) {
        if (v.sumWeight < 0.25 && v.hits <= 2) {
          this.voxels.delete(k);
          freed++;
          if (freed >= 10_000) break;
        }
      }
    }
  }

  private pruneWeakPassCells(): void {
    let freed = 0;
    for (const [k, hits] of this.passCells) {
      if (hits <= 1) {
        this.passCells.delete(k);
        freed++;
        if (freed >= 10_000) break;
      }
    }
  }

  private insertVoxel(
    x: number,
    y: number,
    z: number,
    nx: number,
    ny: number,
    nz: number,
    weight: number,
    vpBit: number,
    isBaseboard: boolean
  ): void {
    if (weight <= 1e-6) return;
    const kx = Math.floor(x / VOXEL_SIZE);
    const ky = Math.floor(y / VOXEL_SIZE);
    const kz = Math.floor(z / VOXEL_SIZE);
    if (kx < -2048 || kx > 2047 || ky < -2048 || ky > 2047 || kz < -2048 || kz > 2047) {
      return;
    }

    const key = hashVoxelKey(kx, ky, kz);
    const existing = this.voxels.get(key);
    if (existing) {
      existing.hits++;
      existing.wSumX += x * weight;
      existing.wSumY += y * weight;
      existing.wSumZ += z * weight;
      existing.sumNx += nx * weight;
      existing.sumNy += ny * weight;
      existing.sumNz += nz * weight;
      existing.sumWeight += weight;
      existing.viewpointMask = (existing.viewpointMask | vpBit) >>> 0;
      existing.logOdds = Math.min(8.0, existing.logOdds + Math.min(1.0, weight * 1.5));
      if (isBaseboard) existing.isBaseboard = true;
      return;
    }

    if (this.voxels.size >= MAX_VOXELS) {
      this.pruneWeakVoxels();
      if (this.voxels.size >= MAX_VOXELS) {
        return;
      }
    }

    this.voxels.set(key, {
      kx,
      ky,
      kz,
      hits: 1,
      wSumX: x * weight,
      wSumY: y * weight,
      wSumZ: z * weight,
      sumNx: nx * weight,
      sumNy: ny * weight,
      sumNz: nz * weight,
      sumWeight: weight,
      viewpointMask: vpBit,
      clearMask: 0,
      logOdds: Math.min(4.0, Math.max(0.5, weight * 1.5)),
      isBaseboard
    });
  }

  public exportPreviewPointCloud(
    maxPoints: number,
    floorY: number,
    ceilingY: number | null
  ): { positions: Float32Array; colors: Float32Array; count: number } {
    const positions = new Float32Array(maxPoints * 3);
    const colors = new Float32Array(maxPoints * 3);

    let eligible = 0;
    for (const v of this.voxels.values()) {
      if (v.hits >= 2 || v.isBaseboard) eligible++;
    }
    if (eligible === 0) {
      return { positions: new Float32Array(0), colors: new Float32Array(0), count: 0 };
    }

    const stride = Math.max(1, Math.ceil(eligible / maxPoints));
    let seen = 0;
    let outIdx = 0;

    for (const v of this.voxels.values()) {
      if (v.hits < 2 && !v.isBaseboard) continue;
      if (seen % stride !== 0) {
        seen++;
        continue;
      }
      seen++;
      if (outIdx >= maxPoints) break;

      const invW = 1 / Math.max(1e-6, v.sumWeight);
      const px = v.wSumX * invW;
      const py = v.wSumY * invW;
      const pz = v.wSumZ * invW;

      const nLen = Math.hypot(v.sumNx, v.sumNy, v.sumNz) || 1;
      const ny = v.sumNy / nLen;

      let cr = 0.20;
      let cg = 0.85;
      let cb = 0.60;
      if (v.isBaseboard) {
        cr = 0.0;
        cg = 0.98;
        cb = 0.82;
      } else if (Math.abs(py - floorY) < 0.09 && ny > 0.65) {
        cr = 0.0;
        cg = 0.95;
        cb = 1.0;
      } else if (
        ENABLE_CEILING_AND_VOLUME &&
        ((ny < -0.30 && py > floorY + 1.0) ||
          (ceilingY !== null && Math.abs(py - ceilingY) < 0.12 && ny < -0.65))
      ) {
        cr = 0.68;
        cg = 0.42;
        cb = 1.0;
      } else if (Math.abs(ny) < 0.35 && py > floorY + 0.04) {
        cr = 0.98;
        cg = 0.65;
        cb = 0.15;
      }

      const base = outIdx * 3;
      positions[base] = px;
      positions[base + 1] = py;
      positions[base + 2] = pz;
      colors[base] = cr;
      colors[base + 1] = cg;
      colors[base + 2] = cb;
      outIdx++;
    }

    return {
      positions: positions.subarray(0, outIdx * 3),
      colors: colors.subarray(0, outIdx * 3),
      count: outIdx
    };
  }
}
