import * as THREE from 'three';

/**
 * Velocity-Aware Sun-Lit Travel Particles
 *
 * Renders near-field space dust and atmospheric moisture motes that react directly to
 * observer movement, camera translation, and logarithmic zooming.
 *
 * Upgraded from flat unlit line sprites to a custom Mie-scattering, soft-tapered GLSL
 * shader so streaks catch warm golden forward sunlight toward the Sun and cool
 * starlight-cobalt ambient in shadow, with smooth head/tail fade and zero per-frame allocations.
 */
export class TravelParticles {
  public mesh: THREE.LineSegments;
  private count: number = 700;
  private positions: Float32Array;
  private colors: Float32Array;
  private endFlags: Float32Array;
  private relativePositions: Float32Array; // [x, y, z] relative to observer
  private radius: number = 110.0;
  private currentSpeed: number = 0;
  private material: THREE.ShaderMaterial;
  private readonly tmpSunDir = new THREE.Vector3(0.55, 0.45, -0.70).normalize();

  constructor() {
    this.positions = new Float32Array(this.count * 2 * 3);
    this.colors = new Float32Array(this.count * 2 * 3);
    this.endFlags = new Float32Array(this.count * 2);
    this.relativePositions = new Float32Array(this.count * 3);

    // Initialize relative positions in a spherical volume
    for (let i = 0; i < this.count; i++) {
      const u = Math.random();
      const r = (0.2 + 0.8 * Math.cbrt(u)) * this.radius;
      const theta = Math.random() * Math.PI * 2;
      const phi = Math.acos(2 * Math.random() - 1);

      this.relativePositions[i * 3] = r * Math.sin(phi) * Math.cos(theta);
      this.relativePositions[i * 3 + 1] = r * Math.sin(phi) * Math.sin(theta);
      this.relativePositions[i * 3 + 2] = r * Math.cos(phi);

      this.endFlags[i * 2] = 1.0;     // Head
      this.endFlags[i * 2 + 1] = 0.0; // Tail
    }

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(this.positions, 3).setUsage(THREE.DynamicDrawUsage));
    geometry.setAttribute('color', new THREE.BufferAttribute(this.colors, 3).setUsage(THREE.DynamicDrawUsage));
    geometry.setAttribute('aEnd', new THREE.BufferAttribute(this.endFlags, 1));

    this.material = new THREE.ShaderMaterial({
      uniforms: {
        uSunDir: { value: this.tmpSunDir.clone() },
        uCamPos: { value: new THREE.Vector3() },
        uAirDensity: { value: 0.0 },
      },
      vertexShader: /* glsl */ `
        attribute vec3 color;
        attribute float aEnd;
        varying vec3 vColor;
        varying float vEnd;
        varying vec3 vWorldPos;
        void main() {
          vColor = color;
          vEnd = aEnd;
          vWorldPos = (modelMatrix * vec4(position, 1.0)).xyz;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec3 uSunDir;
        uniform vec3 uCamPos;
        uniform float uAirDensity;
        varying vec3 vColor;
        varying float vEnd;
        varying vec3 vWorldPos;

        float hgPhase(float cosTheta, float g) {
          float g2 = g * g;
          float denom = max(0.08, 1.0 + g2 - 2.0 * g * cosTheta);
          return (1.0 - g2) / (4.0 * 3.14159265 * pow(denom, 1.5));
        }

        void main() {
          // Soft tapered streak tips so no hard pixel endpoints appear
          float taper = smoothstep(0.0, 0.28, vEnd) * (1.0 - smoothstep(0.88, 1.0, vEnd));
          vec3 rel = vWorldPos - uCamPos;
          float dist = length(rel);
          float nearSoft = smoothstep(3.5, 16.0, dist);
          vec3 viewDir = rel / max(dist, 1e-4);
          float cosTheta = dot(viewDir, normalize(uSunDir));
          float mie = hgPhase(cosTheta, 0.72);
          vec3 warmSun = vec3(1.18, 0.96, 0.74);
          vec3 coolShadow = mix(vec3(0.68, 0.80, 1.0), vec3(0.45, 0.66, 0.95), clamp(uAirDensity, 0.0, 1.0));
          vec3 lightTint = mix(coolShadow, warmSun * (0.95 + 0.45 * min(mie, 2.0)), clamp(0.25 + mie * 0.42, 0.0, 1.0));
          vec3 outCol = vColor * lightTint * taper * nearSoft;
          float lum = max(outCol.r, max(outCol.g, outCol.b));
          if (lum < 0.002) discard;
          gl_FragColor = vec4(outCol, clamp(lum, 0.0, 0.88));
        }
      `,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });

    this.mesh = new THREE.LineSegments(geometry, this.material);
    this.mesh.name = 'velocity_travel_particles';
    this.mesh.frustumCulled = false;
    this.mesh.userData.noAO = true;
  }

  /**
   * Updates particle positions and streak elongation based on camera state.
   * Optional `sunDir` and `airDensity` enable live Mie backlit sun scattering without breaking callers.
   */
  public update(
    cameraPos: THREE.Vector3,
    velocityVector: THREE.Vector3,
    zoomRate: number,
    deltaSec: number,
    sunDir?: THREE.Vector3,
    airDensity = 0,
  ): void {
    const velSpeed = velocityVector.length();
    const effectiveTravelSpeed = velSpeed + Math.abs(zoomRate) * 45.0;

    // Smooth speed damping
    this.currentSpeed += (Math.min(420.0, effectiveTravelSpeed) - this.currentSpeed) * Math.min(1.0, deltaSec * 8.0);

    (this.material.uniforms.uCamPos.value as THREE.Vector3).copy(cameraPos);
    this.material.uniforms.uAirDensity.value = THREE.MathUtils.clamp(airDensity, 0, 1);
    if (sunDir && sunDir.lengthSq() > 1e-6) {
      (this.material.uniforms.uSunDir.value as THREE.Vector3).copy(sunDir).normalize();
    } else if (cameraPos.lengthSq() > 1e-4) {
      // In heliocentric SolarSystemScene, Sun sits at origin -> direction toward Sun is -normalize(cameraPos)
      (this.material.uniforms.uSunDir.value as THREE.Vector3).copy(cameraPos).negate().normalize();
    }

    const isMoving = this.currentSpeed > 0.8;
    const streakLength = Math.min(28.0, this.currentSpeed * 0.16 + Math.abs(zoomRate) * 14.0);
    const alpha = Math.min(0.85, Math.max(0.08, (this.currentSpeed - 0.5) * 0.08));

    // Travel direction vector (pointing backwards for trail)
    let dirX = 0;
    let dirY = 0;
    let dirZ = -1;

    if (velSpeed > 0.01) {
      dirX = -velocityVector.x / velSpeed;
      dirY = -velocityVector.y / velSpeed;
      dirZ = -velocityVector.z / velSpeed;
    } else if (Math.abs(zoomRate) > 0.01) {
      dirZ = zoomRate > 0 ? 1 : -1;
    }

    const posAttr = this.mesh.geometry.attributes.position as THREE.BufferAttribute;
    const colAttr = this.mesh.geometry.attributes.color as THREE.BufferAttribute;

    const boxSize = this.radius * 2;
    const halfBox = this.radius;

    for (let i = 0; i < this.count; i++) {
      const idx3 = i * 3;
      const v0 = i * 6;     // Head vertex
      const v1 = i * 6 + 3; // Tail vertex

      if (isMoving) {
        this.relativePositions[idx3] += dirX * this.currentSpeed * deltaSec * 0.5;
        this.relativePositions[idx3 + 1] += dirY * this.currentSpeed * deltaSec * 0.5;
        this.relativePositions[idx3 + 2] += dirZ * this.currentSpeed * deltaSec * 0.5;
      }

      for (let c = 0; c < 3; c++) {
        if (this.relativePositions[idx3 + c] > halfBox) {
          this.relativePositions[idx3 + c] -= boxSize;
        } else if (this.relativePositions[idx3 + c] < -halfBox) {
          this.relativePositions[idx3 + c] += boxSize;
        }
      }

      const hx = cameraPos.x + this.relativePositions[idx3];
      const hy = cameraPos.y + this.relativePositions[idx3 + 1];
      const hz = cameraPos.z + this.relativePositions[idx3 + 2];

      this.positions[v0] = hx;
      this.positions[v0 + 1] = hy;
      this.positions[v0 + 2] = hz;

      if (streakLength > 0.4) {
        this.positions[v1] = hx + dirX * streakLength;
        this.positions[v1 + 1] = hy + dirY * streakLength;
        this.positions[v1 + 2] = hz + dirZ * streakLength;
      } else {
        this.positions[v1] = hx + 0.05;
        this.positions[v1 + 1] = hy + 0.05;
        this.positions[v1 + 2] = hz + 0.05;
      }

      const headBrightness = alpha * 1.25;
      const tailBrightness = alpha * 0.14;

      this.colors[v0] = 0.90 * headBrightness;
      this.colors[v0 + 1] = 0.94 * headBrightness;
      this.colors[v0 + 2] = 1.00 * headBrightness;

      this.colors[v1] = 0.65 * tailBrightness;
      this.colors[v1 + 1] = 0.80 * tailBrightness;
      this.colors[v1 + 2] = 0.95 * tailBrightness;
    }

    posAttr.needsUpdate = true;
    colAttr.needsUpdate = true;
  }

  public dispose(): void {
    this.mesh.geometry.dispose();
    this.material.dispose();
  }
}
