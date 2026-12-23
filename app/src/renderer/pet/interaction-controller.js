import { BoxGeometry, Mesh, MeshBasicMaterial, Raycaster, Vector2 } from 'three';
/** Bone-relative hit regions inspired by AIRI interaction.ts; adapted for Electron drag ownership. */
export function isClickGesture(start, end, threshold = 6) {
  const dx = end.x - start.x; const dy = end.y - start.y;
  return dx * dx + dy * dy < threshold * threshold;
}
export class InteractionController {
  constructor(vrm, camera) {
    this.vrm = vrm; this.camera = camera;
    this.ray = new Raycaster(); this.pointer = new Vector2();
    this.material = new MeshBasicMaterial({ visible: false });
    this.colliders = [];
    for (const [boneName, kind, size, offset] of [
      ['head', 'head', [0.24, 0.3, 0.26], [0, 0.08, 0]],
      ['leftHand', 'hand', [0.16, 0.18, 0.16], [0, 0, 0]],
      ['rightHand', 'hand', [0.16, 0.18, 0.16], [0, 0, 0]],
      ['chest', 'body', [0.3, 0.4, 0.23], [0, 0, 0]],
    ]) {
      const bone = vrm.humanoid?.getNormalizedBoneNode(boneName);
      if (!bone) continue;
      const collider = new Mesh(new BoxGeometry(...size), this.material);
      collider.position.set(...offset); collider.userData.petRegion = kind;
      bone.add(collider); this.colliders.push(collider);
    }
    this.modelMeshes = [];
    vrm.scene.traverse((object) => { if (object.isMesh && !object.userData.petRegion) this.modelMeshes.push(object); });
  }
  hit(clientX, clientY, rect) {
    if (!(rect.width > 0 && rect.height > 0)) return null;
    this.pointer.set((clientX - rect.left) / rect.width * 2 - 1, 1 - (clientY - rect.top) / rect.height * 2);
    this.vrm.scene.updateMatrixWorld(true);
    this.camera.updateMatrixWorld();
    this.ray.setFromCamera(this.pointer, this.camera);
    const region = this.ray.intersectObjects(this.colliders, false)[0];
    if (region) return region.object.userData.petRegion;
    return this.ray.intersectObjects(this.modelMeshes, false).length ? 'body' : null;
  }
  dispose() {
    for (const collider of this.colliders) { collider.removeFromParent(); collider.geometry.dispose(); }
    this.material.dispose(); this.colliders.length = 0; this.modelMeshes.length = 0;
  }
}
