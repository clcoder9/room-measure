import * as THREE from 'three';
import {
  UnitSystem,
  calculateAverageFloorHeight,
  calculateHorizontalDistance,
  formatDistance
} from '../measurement/math';

export interface LiveMarkerOverlayCallbacks {
  onBeginFineTune: () => void;
  onCornerDrag: (index: number, newX: number, newZ: number, finalize: boolean) => void;
  onWallSlide: (wallIndex: number, newX: number, newZ: number, finalize: boolean) => void;
  onTapCloseCorner?: () => void;
  onDragStateChange?: (dragging: boolean) => void;
}

interface ActiveDragState {
  kind: 'corner' | 'wall';
  index: number;
  pointerId: number;
  floorY: number;
  grabOffsetXZ: [number, number];
  pointerDownClient: [number, number];
  didMove: boolean;
  beganFineTune: boolean;
  lastWorldXZ: [number, number];
  mergeTargetIndex: number | null;
}

/**
 * Projects 3D floor corners and closed wall midpoints into screen space over the live
 * WebXR camera / 3D Viewer feed so users can press-and-drag markers directly in view.
 */
export class LiveMarkerOverlay {
  private layerEl: HTMLDivElement;
  private dragPillEl: HTMLDivElement;
  private cornerHandles: HTMLButtonElement[] = [];
  private wallHandles: HTMLButtonElement[] = [];

  private callbacks: LiveMarkerOverlayCallbacks;
  private activeDrag: ActiveDragState | null = null;

  private lastFloorPoints: THREE.Vector3[] = [];
  private lastIsClosed = false;
  private lastCamera: THREE.Camera | null = null;
  private lastUnitSystem: UnitSystem = 'metric';
  private lastOrthoSnapEnabled = true;

  private readonly tmpVec = new THREE.Vector3();
  private readonly tmpView = new THREE.Vector3();
  private readonly tmpOrigin = new THREE.Vector3();
  private readonly tmpWorld = new THREE.Vector3();
  private readonly tmpDir = new THREE.Vector3();
  private readonly tmpHit = new THREE.Vector3();
  private readonly tmpInvProj = new THREE.Matrix4();
  private readonly tmpPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);

  constructor(parent: HTMLElement, callbacks: LiveMarkerOverlayCallbacks) {
    this.callbacks = callbacks;

    this.layerEl = document.createElement('div');
    this.layerEl.className = 'live-markers-layer hidden';
    this.layerEl.setAttribute('aria-label', 'Live floor corner and wall handles');

    this.dragPillEl = document.createElement('div');
    this.dragPillEl.className = 'live-drag-pill hidden';
    this.dragPillEl.setAttribute('role', 'status');
    this.dragPillEl.setAttribute('aria-live', 'polite');

    this.layerEl.appendChild(this.dragPillEl);
    parent.prepend(this.layerEl);

    this.layerEl.addEventListener('beforexrselect', (e) => {
      e.preventDefault();
    });
  }

  public isDragging(): boolean {
    return this.activeDrag !== null;
  }

  public cancelDrag(): void {
    if (!this.activeDrag) return;
    const { kind, index, didMove, lastWorldXZ } = this.activeDrag;
    this.activeDrag = null;
    this.dragPillEl.classList.add('hidden');
    this.dragPillEl.classList.remove('is-merge');

    if (didMove) {
      if (kind === 'corner') {
        this.callbacks.onCornerDrag(index, lastWorldXZ[0], lastWorldXZ[1], true);
      } else {
        this.callbacks.onWallSlide(index, lastWorldXZ[0], lastWorldXZ[1], true);
      }
    }

    this.callbacks.onDragStateChange?.(false);
    this.clearHandleStates();
  }

  public update(
    floorPoints: THREE.Vector3[],
    isClosed: boolean,
    camera: THREE.Camera,
    visible: boolean,
    unitSystem: UnitSystem = 'metric',
    orthoSnapEnabled: boolean = true
  ): void {
    this.lastFloorPoints = floorPoints;
    this.lastIsClosed = isClosed;
    this.lastCamera = camera;
    this.lastUnitSystem = unitSystem;
    this.lastOrthoSnapEnabled = orthoSnapEnabled;

    if (!visible || floorPoints.length === 0) {
      if (this.activeDrag) {
        this.cancelDrag();
      }
      this.layerEl.classList.add('hidden');
      this.hideAllHandles();
      return;
    }

    this.layerEl.classList.remove('hidden');

    const rect = this.layerEl.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) {
      this.hideAllHandles();
      return;
    }

    const projCam = this.resolveProjectionCamera(camera);
    projCam.updateMatrixWorld();
    projCam.matrixWorldInverse.copy(projCam.matrixWorld).invert();

    const n = floorPoints.length;
    this.ensureCornerHandles(n);

    const projectedCorners: ({ x: number; y: number } | null)[] = new Array(n);
    const drag = this.activeDrag;

    let flushMergeCorners: [number, number] | null = null;
    if (drag && drag.kind === 'wall' && isClosed && n > 4) {
      const wA = drag.index;
      const wB = (wA + 1) % n;
      const wPrev = (wA - 1 + n) % n;
      const wNext = (wB + 1) % n;
      const flushA = calculateHorizontalDistance(floorPoints[wA], floorPoints[wPrev]) <= 0.04;
      const flushB = calculateHorizontalDistance(floorPoints[wB], floorPoints[wNext]) <= 0.04;
      if (flushA || flushB) {
        flushMergeCorners = [flushA ? wA : -1, flushB ? wB : -1];
      }
    }

    for (let i = 0; i < n; i++) {
      const btn = this.cornerHandles[i];
      const screenPt = this.projectWorldPoint(floorPoints[i], projCam, rect);
      projectedCorners[i] = screenPt;

      if (!screenPt) {
        btn.classList.add('hidden');
        continue;
      }

      btn.classList.remove('hidden');
      btn.style.transform = `translate3d(${screenPt.x.toFixed(1)}px, ${screenPt.y.toFixed(1)}px, 0) translate(-50%, -50%)`;
      btn.classList.toggle('is-first', i === 0);

      const isDraggingThis = drag?.kind === 'corner' && drag.index === i;
      const isMergeTarget =
        (drag?.kind === 'corner' && drag.mergeTargetIndex === i) ||
        (flushMergeCorners !== null && (flushMergeCorners[0] === i || flushMergeCorners[1] === i));

      btn.classList.toggle('is-dragging', isDraggingThis);
      btn.classList.toggle('is-merge-target', Boolean(isMergeTarget));
      btn.setAttribute('aria-label', `Drag corner #${i + 1}`);
    }

    for (let i = n; i < this.cornerHandles.length; i++) {
      this.cornerHandles[i].classList.add('hidden');
    }

    const showWalls = isClosed && n >= 3;
    const wallCount = showWalls ? n : 0;
    this.ensureWallHandles(wallCount);

    for (let i = 0; i < wallCount; i++) {
      const btn = this.wallHandles[i];
      const p1 = floorPoints[i];
      const p2 = floorPoints[(i + 1) % n];
      const midWorld = this.tmpVec.set(
        (p1.x + p2.x) * 0.5,
        (p1.y + p2.y) * 0.5,
        (p1.z + p2.z) * 0.5
      );
      const midScreen = this.projectWorldPoint(midWorld, projCam, rect);
      const isDraggingThis = drag?.kind === 'wall' && drag.index === i;

      if (!midScreen) {
        btn.classList.add('hidden');
        continue;
      }

      // Avoid handle collisions on short or steeply foreshortened walls unless actively dragging
      const c1 = projectedCorners[i];
      const c2 = projectedCorners[(i + 1) % n];
      const tooCloseToCorner =
        !isDraggingThis &&
        ((c1 && Math.hypot(midScreen.x - c1.x, midScreen.y - c1.y) < 48) ||
          (c2 && Math.hypot(midScreen.x - c2.x, midScreen.y - c2.y) < 48));

      if (tooCloseToCorner) {
        btn.classList.add('hidden');
        continue;
      }

      btn.classList.remove('hidden');
      btn.style.transform = `translate3d(${midScreen.x.toFixed(1)}px, ${midScreen.y.toFixed(1)}px, 0) translate(-50%, -50%)`;
      btn.classList.toggle('is-dragging', isDraggingThis);
      btn.setAttribute('aria-label', `Drag wall #${i + 1}`);
    }

    for (let i = wallCount; i < this.wallHandles.length; i++) {
      this.wallHandles[i].classList.add('hidden');
    }

    if (drag && drag.didMove) {
      this.updateDragFeedbackPill();
    }
  }

  private resolveProjectionCamera(camera: THREE.Camera): THREE.Camera {
    const arrCam = camera as THREE.ArrayCamera;
    if (arrCam.isArrayCamera && Array.isArray(arrCam.cameras) && arrCam.cameras.length > 0) {
      return arrCam.cameras[0];
    }
    return camera;
  }

  private projectWorldPoint(
    worldPoint: THREE.Vector3,
    projCam: THREE.Camera,
    rect: DOMRect
  ): { x: number; y: number } | null {
    this.tmpView.copy(worldPoint).applyMatrix4(projCam.matrixWorldInverse);
    if (this.tmpView.z >= -0.05) {
      return null;
    }

    this.tmpView.copy(worldPoint).project(projCam);
    if (
      !Number.isFinite(this.tmpView.x) ||
      !Number.isFinite(this.tmpView.y) ||
      !Number.isFinite(this.tmpView.z) ||
      Math.abs(this.tmpView.x) > 1.06 ||
      Math.abs(this.tmpView.y) > 1.06 ||
      this.tmpView.z < -1 ||
      this.tmpView.z > 1
    ) {
      return null;
    }

    return {
      x: (this.tmpView.x * 0.5 + 0.5) * rect.width,
      y: (-this.tmpView.y * 0.5 + 0.5) * rect.height
    };
  }

  private projectWorldPointUnclamped(
    worldPoint: THREE.Vector3,
    projCam: THREE.Camera,
    rect: DOMRect
  ): { x: number; y: number } | null {
    this.tmpView.copy(worldPoint).applyMatrix4(projCam.matrixWorldInverse);
    if (this.tmpView.z >= -0.05) return null;
    this.tmpView.copy(worldPoint).project(projCam);
    if (!Number.isFinite(this.tmpView.x) || !Number.isFinite(this.tmpView.y)) return null;
    return {
      x: (this.tmpView.x * 0.5 + 0.5) * rect.width,
      y: (-this.tmpView.y * 0.5 + 0.5) * rect.height
    };
  }

  private unprojectPointerToFloor(
    clientX: number,
    clientY: number,
    floorY: number
  ): THREE.Vector3 | null {
    if (!this.lastCamera) return null;
    const rect = this.layerEl.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return null;

    const projCam = this.resolveProjectionCamera(this.lastCamera);
    projCam.updateMatrixWorld();

    const ndcX = ((clientX - rect.left) / rect.width) * 2 - 1;
    const ndcY = -((clientY - rect.top) / rect.height) * 2 + 1;

    this.tmpOrigin.setFromMatrixPosition(projCam.matrixWorld);
    this.tmpInvProj.copy(projCam.projectionMatrix).invert();
    this.tmpWorld
      .set(ndcX, ndcY, 0.5)
      .applyMatrix4(this.tmpInvProj)
      .applyMatrix4(projCam.matrixWorld);
    this.tmpDir.copy(this.tmpWorld).sub(this.tmpOrigin).normalize();

    if (Math.abs(this.tmpDir.y) < 0.03) return null;

    this.tmpPlane.setComponents(0, 1, 0, -floorY);
    const ray = new THREE.Ray(this.tmpOrigin, this.tmpDir);
    if (!ray.intersectPlane(this.tmpPlane, this.tmpHit)) return null;

    const toHit = this.tmpWorld.copy(this.tmpHit).sub(this.tmpOrigin);
    if (toHit.dot(this.tmpDir) <= 0.05 || toHit.length() > 25) {
      return null;
    }

    return this.tmpHit.clone();
  }

  private ensureCornerHandles(count: number): void {
    while (this.cornerHandles.length < count) {
      const idx = this.cornerHandles.length;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'live-marker-handle corner-handle hidden';

      const dot = document.createElement('span');
      dot.className = 'live-marker-dot';
      dot.textContent = String(idx + 1);
      btn.appendChild(dot);

      this.bindHandleEvents(btn, 'corner', idx);
      this.cornerHandles.push(btn);
      this.layerEl.appendChild(btn);
    }
  }

  private ensureWallHandles(count: number): void {
    while (this.wallHandles.length < count) {
      const idx = this.wallHandles.length;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'live-marker-handle wall-handle hidden';

      const pill = document.createElement('span');
      pill.className = 'live-wall-pill';
      pill.setAttribute('aria-hidden', 'true');
      btn.appendChild(pill);

      this.bindHandleEvents(btn, 'wall', idx);
      this.wallHandles.push(btn);
      this.layerEl.appendChild(btn);
    }
  }

  private bindHandleEvents(btn: HTMLButtonElement, kind: 'corner' | 'wall', index: number): void {
    btn.addEventListener('beforexrselect', (e) => {
      e.preventDefault();
    });

    btn.addEventListener('click', (e) => {
      e.stopPropagation();
    });

    btn.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      if (this.activeDrag) return;
      e.stopPropagation();
      e.preventDefault();

      const pts = this.lastFloorPoints;
      if (kind === 'corner' && index >= pts.length) return;
      if (kind === 'wall' && (!this.lastIsClosed || pts.length < 3 || index >= pts.length)) return;

      const avgFloorY = calculateAverageFloorHeight(pts);
      let anchorX: number;
      let anchorZ: number;
      let floorY: number;

      if (kind === 'corner') {
        anchorX = pts[index].x;
        anchorZ = pts[index].z;
        floorY = pts[index].y;
      } else {
        const p1 = pts[index];
        const p2 = pts[(index + 1) % pts.length];
        anchorX = (p1.x + p2.x) * 0.5;
        anchorZ = (p1.z + p2.z) * 0.5;
        floorY = avgFloorY;
      }

      const hit = this.unprojectPointerToFloor(e.clientX, e.clientY, floorY);
      const grabOffsetXZ: [number, number] = hit
        ? [anchorX - hit.x, anchorZ - hit.z]
        : [0, 0];

      this.activeDrag = {
        kind,
        index,
        pointerId: e.pointerId,
        floorY,
        grabOffsetXZ,
        pointerDownClient: [e.clientX, e.clientY],
        didMove: false,
        beganFineTune: false,
        lastWorldXZ: [anchorX, anchorZ],
        mergeTargetIndex: null
      };

      this.callbacks.onDragStateChange?.(true);
      try {
        btn.setPointerCapture(e.pointerId);
      } catch {
        // Ignore pointer capture errors
      }
    });

    btn.addEventListener('pointermove', (e) => {
      const drag = this.activeDrag;
      if (!drag || drag.kind !== kind || drag.index !== index || drag.pointerId !== e.pointerId) {
        return;
      }
      e.stopPropagation();
      e.preventDefault();

      if (!drag.didMove) {
        const movePx = Math.hypot(
          e.clientX - drag.pointerDownClient[0],
          e.clientY - drag.pointerDownClient[1]
        );
        if (movePx <= 4) return;
        drag.didMove = true;
      }

      if (!drag.beganFineTune) {
        drag.beganFineTune = true;
        this.callbacks.onBeginFineTune();
      }

      const hit = this.unprojectPointerToFloor(e.clientX, e.clientY, drag.floorY);
      if (!hit) return;

      let wx = hit.x + drag.grabOffsetXZ[0];
      let wz = hit.z + drag.grabOffsetXZ[1];

      if (drag.kind === 'corner') {
        const snapped = this.applyCornerDragSnapping(drag, wx, wz, e.clientX, e.clientY);
        wx = snapped.wx;
        wz = snapped.wz;
        drag.mergeTargetIndex = snapped.mergeTargetIndex;
        drag.lastWorldXZ = [wx, wz];
        this.callbacks.onCornerDrag(drag.index, wx, wz, false);
      } else {
        drag.lastWorldXZ = [wx, wz];
        this.callbacks.onWallSlide(drag.index, wx, wz, false);
      }

      this.updateDragFeedbackPill();
    });

    const handleEnd = (e: PointerEvent) => {
      const drag = this.activeDrag;
      if (!drag || drag.kind !== kind || drag.index !== index || drag.pointerId !== e.pointerId) {
        return;
      }
      e.stopPropagation();

      const { didMove, lastWorldXZ } = drag;
      this.activeDrag = null;
      this.dragPillEl.classList.add('hidden');
      this.dragPillEl.classList.remove('is-merge');

      if (didMove) {
        if (kind === 'corner') {
          this.callbacks.onCornerDrag(index, lastWorldXZ[0], lastWorldXZ[1], true);
        } else {
          this.callbacks.onWallSlide(index, lastWorldXZ[0], lastWorldXZ[1], true);
        }
      } else if (kind === 'corner' && index === 0 && !this.lastIsClosed && this.lastFloorPoints.length >= 3) {
        this.callbacks.onTapCloseCorner?.();
      }

      this.callbacks.onDragStateChange?.(false);
      this.clearHandleStates();

      try {
        if (btn.hasPointerCapture(e.pointerId)) {
          btn.releasePointerCapture(e.pointerId);
        }
      } catch {
        // Ignore
      }
    };

    btn.addEventListener('pointerup', handleEnd);
    btn.addEventListener('pointercancel', handleEnd);
  }

  private applyCornerDragSnapping(
    drag: ActiveDragState,
    rawX: number,
    rawZ: number,
    clientX: number,
    clientY: number
  ): { wx: number; wz: number; mergeTargetIndex: number | null } {
    let wx = rawX;
    let wz = rawZ;
    let mergeTargetIndex: number | null = null;

    const pts = this.lastFloorPoints;
    const n = pts.length;
    const minVerts = this.lastIsClosed ? 3 : 2;
    const idx = drag.index;

    const adjIndices: number[] = [];
    if (this.lastIsClosed || idx > 0) {
      adjIndices.push((idx - 1 + n) % n);
    }
    if (this.lastIsClosed || idx + 1 < n) {
      adjIndices.push((idx + 1) % n);
    }

    // 1. Merge snap onto adjacent corners
    if (n > minVerts && this.lastCamera) {
      const rect = this.layerEl.getBoundingClientRect();
      const projCam = this.resolveProjectionCamera(this.lastCamera);
      const localX = clientX - rect.left;
      const localY = clientY - rect.top;

      let bestDistPx = Infinity;
      for (const ai of adjIndices) {
        if (ai === idx) continue;
        const ap = pts[ai];
        const distM = Math.hypot(wx - ap.x, wz - ap.z);
        const apScreen = this.projectWorldPointUnclamped(ap, projCam, rect);
        const distPx = apScreen ? Math.hypot(localX - apScreen.x, localY - apScreen.y) : Infinity;

        if ((distPx <= 28 || distM <= 0.16) && distPx < bestDistPx) {
          bestDistPx = distPx;
          mergeTargetIndex = ai;
        }
      }

      if (mergeTargetIndex !== null) {
        const mp = pts[mergeTargetIndex];
        return { wx: mp.x, wz: mp.z, mergeTargetIndex };
      }
    }

    // 2. Gentle orthogonal snap when Ortho Snap is enabled
    if (this.lastOrthoSnapEnabled && n >= 3) {
      const orthoTolM = 0.055;
      let snappedPerp = false;

      // Snap onto line perpendicular to adjacent edge(s) at adjacent corner
      for (const ai of adjIndices) {
        const anchor = pts[ai];
        const otherIdx = ai === (idx - 1 + n) % n
          ? (this.lastIsClosed || ai > 0 ? (ai - 1 + n) % n : -1)
          : (this.lastIsClosed || ai + 1 < n ? (ai + 1) % n : -1);

        if (otherIdx !== -1 && otherIdx !== idx) {
          const prev = pts[otherIdx];
          const ex = anchor.x - prev.x;
          const ez = anchor.z - prev.z;
          const eLen = Math.hypot(ex, ez);
          if (eLen >= 0.05) {
            const ux = ex / eLen;
            const uz = ez / eLen;
            // Perpendicular line passing through anchor has normal (ux, uz)
            const distFromPerp = (wx - anchor.x) * ux + (wz - anchor.z) * uz;
            if (Math.abs(distFromPerp) <= orthoTolM) {
              wx -= distFromPerp * ux;
              wz -= distFromPerp * uz;
              snappedPerp = true;
              break;
            }
          }
        }
      }

      // Also support world X/Z axis alignment with adjacent corners
      if (!snappedPerp) {
        for (const ai of adjIndices) {
          const ap = pts[ai];
          if (Math.abs(wx - ap.x) <= orthoTolM) wx = ap.x;
          if (Math.abs(wz - ap.z) <= orthoTolM) wz = ap.z;
        }
      }
    }

    return { wx, wz, mergeTargetIndex: null };
  }

  private updateDragFeedbackPill(): void {
    const drag = this.activeDrag;
    const pts = this.lastFloorPoints;
    if (!drag || !drag.didMove || pts.length === 0) {
      this.dragPillEl.classList.add('hidden');
      return;
    }

    const n = pts.length;
    if (drag.kind === 'corner') {
      if (drag.mergeTargetIndex !== null) {
        this.dragPillEl.textContent = `⚡ Release to Merge (#${drag.index + 1} → #${drag.mergeTargetIndex + 1})`;
        this.dragPillEl.classList.add('is-merge');
      } else {
        const idx = drag.index;
        const curr = pts[idx];
        const segParts: string[] = [];
        if (curr && (this.lastIsClosed || idx > 0)) {
          const prev = pts[(idx - 1 + n) % n];
          segParts.push(formatDistance(calculateHorizontalDistance(prev, curr), this.lastUnitSystem));
        }
        if (curr && (this.lastIsClosed || idx + 1 < n)) {
          const next = pts[(idx + 1) % n];
          segParts.push(formatDistance(calculateHorizontalDistance(curr, next), this.lastUnitSystem));
        }
        this.dragPillEl.textContent =
          segParts.length > 0
            ? `Corner #${idx + 1} • ${segParts.join(' / ')}`
            : `Moving Corner #${idx + 1}`;
        this.dragPillEl.classList.remove('is-merge');
      }
    } else {
      const wA = drag.index;
      const wB = (wA + 1) % n;
      const wPrev = (wA - 1 + n) % n;
      const wNext = (wB + 1) % n;
      const isFlushMerge =
        this.lastIsClosed &&
        n > 4 &&
        (calculateHorizontalDistance(pts[wA], pts[wPrev]) <= 0.04 ||
          calculateHorizontalDistance(pts[wB], pts[wNext]) <= 0.04);

      if (isFlushMerge) {
        this.dragPillEl.textContent = `⚡ Release for Flush Merge (Wall #${wA + 1})`;
        this.dragPillEl.classList.add('is-merge');
      } else {
        const wallLen =
          pts[wA] && pts[wB] ? calculateHorizontalDistance(pts[wA], pts[wB]) : 0;
        this.dragPillEl.textContent = `Wall #${wA + 1} • ${formatDistance(wallLen, this.lastUnitSystem)}`;
        this.dragPillEl.classList.remove('is-merge');
      }
    }

    this.dragPillEl.classList.remove('hidden');
  }

  private clearHandleStates(): void {
    for (const btn of this.cornerHandles) {
      btn.classList.remove('is-dragging', 'is-merge-target');
    }
    for (const btn of this.wallHandles) {
      btn.classList.remove('is-dragging');
    }
  }

  private hideAllHandles(): void {
    for (const btn of this.cornerHandles) {
      btn.classList.add('hidden');
      btn.classList.remove('is-dragging', 'is-merge-target');
    }
    for (const btn of this.wallHandles) {
      btn.classList.add('hidden');
      btn.classList.remove('is-dragging');
    }
    this.dragPillEl.classList.add('hidden');
  }
}
