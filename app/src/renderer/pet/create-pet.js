import { Pet } from '../ui/pet.js';
export async function createPet(container, skin, options) {
  if (skin.format === 'vrm') {
    const { Pet3D } = await import('./pet3d.js');
    return new Pet3D(container, options);
  }
  return new Pet(container);
}
