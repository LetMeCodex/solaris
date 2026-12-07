import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import {
  DEFAULT_FLIGHT_CASCADES,
  ShadowRig,
  VOGEL_PCSS_SHADOW_GLSL,
  computeLightBasis,
  snapCenterToTexelGrid,
} from '../rendering/ShadowRig';
import {
  classifyJetMaterialRole,
  createJetMicroDetailMaps,
  enhanceJetMaterials,
  schlickFresnel,
  titaniumHeatIridescenceRGB,
} from '../rendering/JetMaterials';
import {
  JET_SKINS,
  JET_SKIN_BY_ID,
  getJetSkinPbrProfile,
  type JetSkinId,
} from '../flight/JetSkins';

describe('ShadowRig — 3-Cascade Texel-Snapped CSM + Vogel-Disk PCSS', () => {
  it('configures 3 cascades with exact flight ranges and resolutions without double-lighting', () => {
    const rig = new ShadowRig({ mode: 'flight', intensity: 3.4 });
    const cascades = rig.getCascades();

    expect(cascades).toHaveLength(3);
    expect(cascades[0].spec.near).toBeCloseTo(0.2, 4);
    expect(cascades[0].spec.far).toBe(24);
    expect(cascades[0].spec.mapSize).toBe(2048);

    expect(cascades[1].spec.near).toBe(24);
    expect(cascades[1].spec.far).toBe(160);
    expect(cascades[1].spec.mapSize).toBe(1024);

    expect(cascades[2].spec.near).toBe(160);
    expect(cascades[2].spec.far).toBe(1200);
    expect(cascades[2].spec.mapSize).toBe(1024);

    // Only Cascade 0 illuminates; Cascades 1 & 2 are shadow-only (intensity = 0)
    expect(cascades[0].light.intensity).toBeCloseTo(3.4, 4);
    expect(cascades[1].light.intensity).toBe(0);
    expect(cascades[2].light.intensity).toBe(0);

    // Default specs match exported constant
    expect(DEFAULT_FLIGHT_CASCADES[0].mapSize).toBe(2048);
    rig.dispose();
  });

  it('constructs orthonormal light bases including near-zenith sun angles without NaN', () => {
    const dirs = [
      new THREE.Vector3(-0.35, 0.85, -0.4),
      new THREE.Vector3(0, 1, 0),
      new THREE.Vector3(0, -1, 0),
      new THREE.Vector3(1, 0.001, 0),
      new THREE.Vector3(0, 0, 0),
    ];
    const right = new THREE.Vector3();
    const up = new THREE.Vector3();
    const fwd = new THREE.Vector3();

    for (const dir of dirs) {
      computeLightBasis(dir, right, up, fwd);
      expect(right.length()).toBeCloseTo(1, 5);
      expect(up.length()).toBeCloseTo(1, 5);
      expect(fwd.length()).toBeCloseTo(1, 5);
      expect(Math.abs(right.dot(up))).toBeLessThan(1e-5);
      expect(Math.abs(right.dot(fwd))).toBeLessThan(1e-5);
      expect(Math.abs(up.dot(fwd))).toBeLessThan(1e-5);
      expect(Number.isFinite(right.x + up.y + fwd.z)).toBe(true);
    }
  });

  it('snaps cascade centers onto exact light-space texel increments to eliminate shadow swimming', () => {
    const right = new THREE.Vector3();
    const up = new THREE.Vector3();
    const fwd = new THREE.Vector3();
    computeLightBasis(new THREE.Vector3(-0.4, 0.82, -0.42), right, up, fwd);

    const halfExtent = 16;
    const mapSize = 2048;
    const expectedTexel = (2 * halfExtent) / mapSize;

    const baseCenter = new THREE.Vector3(12.345, 4.567, -8.901);
    const snappedA = new THREE.Vector3();
    const snappedB = new THREE.Vector3();

    const texelSize = snapCenterToTexelGrid(baseCenter, right, up, fwd, halfExtent, mapSize, snappedA);
    expect(texelSize).toBeCloseTo(expectedTexel, 8);

    // Move by 0.2 texels perpendicular to light: must snap to the EXACT same texel center
    const nudged = snappedA.clone().addScaledVector(right, texelSize * 0.21).addScaledVector(up, -texelSize * 0.18);
    snapCenterToTexelGrid(nudged, right, up, fwd, halfExtent, mapSize, snappedB);
    expect(snappedA.distanceTo(snappedB)).toBeLessThan(1e-6);

    // Move by exactly 3 texels along right: snapped center shifts by exactly 3 * texelSize
    const shifted = snappedA.clone().addScaledVector(right, texelSize * 3.0);
    const snappedC = new THREE.Vector3();
    snapCenterToTexelGrid(shifted, right, up, fwd, halfExtent, mapSize, snappedC);
    expect(snappedC.distanceTo(snappedA)).toBeCloseTo(texelSize * 3.0, 5);
  });

  it('attaches, updates, toggles enabled state, patches materials, and disposes cleanly', () => {
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(45, 16 / 9, 0.2, 2000);
    camera.position.set(0, 5, 18);
    camera.lookAt(0, 1, 0);

    const rig = new ShadowRig({ mode: 'hangar' });
    rig.attach(scene);
    // 3 directional lights + 3 targets = 6 children
    expect(scene.children).toHaveLength(6);

    rig.update(camera, new THREE.Vector3(-0.35, 0.85, -0.4), new THREE.Vector3(0, 1.5, 0));
    const u = rig.getUniforms();
    expect(u.uShadowSplits.value.x).toBe(24);
    expect(u.uShadowSplits.value.y).toBe(160);
    expect(u.uShadowSplits.value.z).toBe(1200);
    expect(u.uShadowParams0.value.x).toBe(2048);
    expect(u.uShadowParams0.value.y).toBeGreaterThan(0);

    rig.setEnabled(false);
    expect(rig.isEnabled()).toBe(false);
    expect(u.uShadowRigEnabled.value).toBe(0);
    expect(rig.getCascades().every((c) => !c.light.castShadow)).toBe(true);

    rig.setEnabled(true);
    expect(rig.isEnabled()).toBe(true);
    expect(u.uShadowRigEnabled.value).toBe(1);

    // Verify Three.js 0.170 lights_fragment_begin chunk matches our ShadowRig injection target
    expect(THREE.ShaderChunk.lights_fragment_begin).toContain(
      'directLight.color *= ( directLight.visible && receiveShadow ) ? getShadow( directionalShadowMap[ i ], directionalLightShadow.shadowMapSize, directionalLightShadow.shadowIntensity, directionalLightShadow.shadowBias, directionalLightShadow.shadowRadius, vDirectionalShadowCoord[ i ] ) : 1.0;',
    );
    expect(VOGEL_PCSS_SHADOW_GLSL).toContain('solarisVogelDisk');
    expect(VOGEL_PCSS_SHADOW_GLSL).toContain('solarisSampleCSM');

    const mat = new THREE.MeshPhysicalMaterial({ color: 0xffffff });
    let prevCalled = false;
    mat.onBeforeCompile = () => {
      prevCalled = true;
    };
    rig.patchMaterial(mat);
    // Idempotent second call must not wrap twice
    const compiledFn = mat.onBeforeCompile;
    rig.patchMaterial(mat);
    expect(mat.onBeforeCompile).toBe(compiledFn);

    const fakeShader = {
      uniforms: {} as Record<string, THREE.IUniform>,
      vertexShader: '#include <common>\n#include <worldpos_vertex>',
      fragmentShader: '#include <shadowmap_pars_fragment>\n#include <lights_fragment_begin>',
    };
    mat.onBeforeCompile(fakeShader as unknown as THREE.WebGLProgramParametersWithUniforms, {} as THREE.WebGLRenderer);
    expect(prevCalled).toBe(true);
    expect(fakeShader.fragmentShader).toContain('solarisSampleCSM');
    expect(fakeShader.uniforms.uShadowMap0).toBeDefined();

    rig.dispose();
    expect(scene.children).toHaveLength(0);
  });
});

describe('JetMaterials & JetSkins — Photorealistic Aircraft PBR', () => {
  it('preserves all 6 liveries with valid Filament PBR micro-surface profiles', () => {
    const ids: JetSkinId[] = [
      'flame_phantom',
      'plasma_ion',
      'nebula_prism',
      'aurora_jade',
      'myth_sovereign',
      'stock',
    ];
    expect(JET_SKINS).toHaveLength(6);
    for (const id of ids) {
      const spec = JET_SKIN_BY_ID[id];
      expect(spec).toBeDefined();
      const pbr = getJetSkinPbrProfile(id);
      expect(pbr.clearcoat).toBeGreaterThanOrEqual(0.35);
      expect(pbr.clearcoat).toBeLessThanOrEqual(1.0);
      expect(pbr.microRoughnessRange[0]).toBeGreaterThanOrEqual(0.10);
      expect(pbr.microRoughnessRange[1]).toBeLessThanOrEqual(0.45);
      expect(pbr.microDetailScale).toBeGreaterThanOrEqual(10);
      expect(pbr.microDetailScale).toBeLessThanOrEqual(20);
      expect(pbr.nozzleIridescence).toBeGreaterThan(0.5);
    }
    // Myth Sovereign has enhanced golden sun specular, relief contrast & luminous lightning core boost
    const myth = getJetSkinPbrProfile('myth_sovereign');
    expect(myth.sunSpecularBoost).toBeGreaterThan(1.3);
    expect(myth.emissiveCoreBoost).toBeGreaterThan(1.4);
    expect(myth.reliefContrast).toBeGreaterThan(1.15);
  });

  it('synthesizes seamless procedural micro-detail rivet/panel normal & roughness DataTextures', () => {
    const maps = createJetMicroDetailMaps(128);
    expect(maps.normalMap.wrapS).toBe(THREE.RepeatWrapping);
    expect(maps.normalMap.wrapT).toBe(THREE.RepeatWrapping);
    expect(maps.normalMap.anisotropy).toBe(16);
    expect(maps.roughnessMap.anisotropy).toBe(16);

    const nData = maps.normalMap.image.data as Uint8Array;
    const rData = maps.roughnessMap.image.data as Uint8Array;
    expect(nData.length).toBe(128 * 128 * 4);

    let minCavity = 255;
    let maxBevel = 0;
    let minNormalZ = 255;
    for (let i = 0; i < nData.length; i += 4) {
      if (nData[i + 2] < minNormalZ) minNormalZ = nData[i + 2];
      if (rData[i + 1] < minCavity) minCavity = rData[i + 1];
      if (rData[i + 3] > maxBevel) maxBevel = rData[i + 3];
    }
    // Tangent normals stay upper-hemisphere, panel seams carve cavity AO, and edges/rivets have bevel glints
    expect(minNormalZ).toBeGreaterThan(128);
    expect(minCavity).toBeLessThan(150);
    expect(maxBevel).toBeGreaterThan(120);
    maps.dispose();
  });

  it('computes physically accurate Schlick Fresnel (F0 = 0.04) and titanium heat-temper iridescence', () => {
    expect(schlickFresnel(1.0, 0.04)).toBeCloseTo(0.04, 5);
    expect(schlickFresnel(0.0, 0.04)).toBeCloseTo(1.0, 5);
    expect(schlickFresnel(0.5, 0.04)).toBeCloseTo(0.04 + 0.96 * Math.pow(0.5, 5), 5);

    const colCool = titaniumHeatIridescenceRGB(0.85, 0.1, new THREE.Color());
    const colHot = titaniumHeatIridescenceRGB(0.25, 0.9, new THREE.Color());
    expect(Number.isFinite(colCool.r + colCool.g + colCool.b)).toBe(true);
    expect(Number.isFinite(colHot.r + colHot.g + colHot.b)).toBe(true);
    // Optical path shift changes chromaticity meaningfully between temper temperatures
    const delta = Math.abs(colCool.r - colHot.r) + Math.abs(colCool.g - colHot.g) + Math.abs(colCool.b - colHot.b);
    expect(delta).toBeGreaterThan(0.15);
  });

  it('classifies aircraft surfaces, enables self-shadowing, and updates uniforms with zero errors', () => {
    const root = new THREE.Group();

    const hullMat = new THREE.MeshPhysicalMaterial({ name: 'fuselage_skin', roughness: 0.4, metalness: 0.1 });
    hullMat.userData.solarisSkinPatched = true;
    const hullMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), hullMat);
    hullMesh.name = 'su30_fuselage';
    hullMesh.receiveShadow = false;

    const canopyMat = new THREE.MeshPhysicalMaterial({ name: 'canopy_glass', transparent: true, opacity: 0.14 });
    canopyMat.userData.solarisCanopyPatched = true;
    const canopyMesh = new THREE.Mesh(new THREE.SphereGeometry(0.5), canopyMat);
    canopyMesh.name = 'canopy_outer';

    const nozzleGroup = new THREE.Group();
    nozzleGroup.name = 'al31fp_nozzle_iris';
    const nozzleMat = new THREE.MeshPhysicalMaterial({ name: 'petal_titanium', metalness: 0.9, roughness: 0.25 });
    const nozzleMesh = new THREE.Mesh(new THREE.CylinderGeometry(0.4, 0.4, 1), nozzleMat);
    nozzleGroup.add(nozzleMesh);

    const wheelGroup = new THREE.Group();
    wheelGroup.name = 'main_gear_wheel_hub';
    const rimMat = new THREE.MeshStandardMaterial({ name: 'machined_rim', metalness: 0.85, roughness: 0.3 });
    const rimMesh = new THREE.Mesh(new THREE.CylinderGeometry(0.2, 0.2, 0.1), rimMat);
    wheelGroup.add(rimMesh);

    const plumeMat = new THREE.ShaderMaterial();
    const plumeMesh = new THREE.Mesh(new THREE.ConeGeometry(0.3, 2), plumeMat);
    plumeMesh.name = 'afterburner_plume';

    root.add(hullMesh, canopyMesh, nozzleGroup, wheelGroup, plumeMesh);

    expect(classifyJetMaterialRole(hullMesh, hullMat)).toBe('hull');
    expect(classifyJetMaterialRole(canopyMesh, canopyMat)).toBe('canopy');
    expect(classifyJetMaterialRole(nozzleMesh, nozzleMat)).toBe('nozzle');
    expect(classifyJetMaterialRole(rimMesh, rimMat)).toBe('brushed_metal');
    expect(classifyJetMaterialRole(plumeMesh, plumeMat)).toBe('skip');

    const rig = new ShadowRig({ mode: 'flight' });
    const enh = enhanceJetMaterials(root, {
      skin: 'myth_sovereign',
      airframe: 'su30',
      shadowRig: rig,
    });

    expect(enh.enhancedCount).toBe(4);
    expect(enh.roleCounts.hull).toBe(1);
    expect(enh.roleCounts.canopy).toBe(1);
    expect(enh.roleCounts.nozzle).toBe(1);
    expect(enh.roleCounts.brushed_metal).toBe(1);
    expect(enh.roleCounts.skip).toBe(1);

    // Self-shadowing enabled on opaque hull/nozzle/rim meshes, disabled on additive plume
    expect(hullMesh.receiveShadow).toBe(true);
    expect(hullMesh.castShadow).toBe(true);
    expect(nozzleMesh.receiveShadow).toBe(true);
    expect(rimMesh.receiveShadow).toBe(true);
    expect(hullMat.userData.solarisShadowRigPatched).toBe(true);
    expect(nozzleMat.iridescence).toBeGreaterThanOrEqual(0.7);
    expect(nozzleMat.anisotropy).toBeGreaterThan(0.6);

    // Skin switching updates uniform profile & clearcoat cleanly
    enh.syncSkin('flame_phantom');
    expect(enh.uniforms.uJmSkinMode.value).toBe(1);
    enh.syncSkin('myth_sovereign');
    expect(enh.uniforms.uJmSkinMode.value).toBe(5);

    enh.update({
      sunDirWorld: new THREE.Vector3(0.2, 0.9, -0.3),
      sunColor: 0xffe4b0,
      sunIntensity: 1.25,
      bellyBounceColor: 0xd49a6a,
      timeSec: 4.2,
    });
    expect(enh.uniforms.uJmSunDirWorld.value.length()).toBeCloseTo(1, 5);
    expect(enh.uniforms.uJmTime.value).toBeCloseTo(4.2, 5);

    enh.dispose();
    rig.dispose();
  });
});
