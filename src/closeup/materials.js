import * as T from 'three';

// Satellite-coupled close-up materials: preserves real Pudong satellite roofs & ground while receiving 3D tree/building shadows.
const detailFunctions = `
  varying vec3 localPoint;
  float noiseCell(vec2 p) {
    vec3 h=fract(vec3(p.xyx)*vec3(.1031,.1030,.0973));
    h+=dot(h,h.yzx+33.33);
    return fract((h.x+h.y)*h.z);
  }
  float stripe(float x,float period,float width) {
    float aa=max(fwidth(x),.005);
    return (1.-smoothstep(width*.5-aa,width*.5+aa,abs(fract(x/period+.5)-.5)*period))*(1.-smoothstep(period*.25,period*.8,aa));
  }
`;
function surface(color, finish, body, uniforms = {}, extraOpts = {}) {
  const material = new T.MeshStandardMaterial({color, roughness: .88, flatShading: true, side:T.DoubleSide, ...extraOpts});
  material.customProgramCacheKey = () => finish;
  material.onBeforeCompile = shader => {
    Object.assign(shader.uniforms, uniforms);
    const building = finish === 'facades';
    shader.vertexShader = 'varying vec3 localPoint;\n' + (building ? 'attribute vec2 limits; varying vec2 limitsHere;\n' : '') + shader.vertexShader;
    shader.vertexShader = shader.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\nlocalPoint=position;'+(building ? 'limitsHere=limits;' : ''));
    let header = detailFunctions;
    if (building) header += 'varying vec2 limitsHere;\nuniform sampler2D satBase;\nuniform float satHalf;\n';
    if (finish === 'ground') header += 'uniform sampler2D groundCover;\nuniform sampler2D satBase;\nuniform float satHalf;\n';
    shader.fragmentShader = header + shader.fragmentShader;
    shader.fragmentShader = shader.fragmentShader.replace('#include <color_fragment>', '#include <color_fragment>\n' + body);
  };
  return material;
}
export function facadeMaterial(satUniforms) {
  const satBase = satUniforms?.baseMap || { value: null };
  const satHalf = satUniforms?.halfWidth || { value: 5400 };
  return surface(0xffffff, 'facades', `
    vec3 n=normalize(cross(dFdx(localPoint),dFdy(localPoint)));
    float h=max(limitsHere.y-limitsHere.x,.5), y=clamp(localPoint.y-limitsHere.x,0.,h);
    vec2 satUv = clamp(localPoint.xz / (2.0 * satHalf) + 0.5, 0.001, 0.999);
    vec3 satCol = texture2D(satBase, satUv).rgb;
    if(abs(n.y)>.62){
      float greenBleed = smoothstep(0.02, 0.09, satCol.g - max(satCol.r, satCol.b));
      float luma = dot(satCol, vec3(0.299, 0.587, 0.114));
      vec3 cleanRoof = mix(satCol, vec3(luma + 0.12, luma + 0.11, luma + 0.10), greenBleed * 0.78);
      float seam=max(stripe(localPoint.x,3.8,.032),stripe(localPoint.z,4.8,.032));
      diffuseColor.rgb = cleanRoof * (1.0 - 0.06 * seam);
    }else{
      vec2 probeUv = clamp((localPoint.xz - normalize(n.xz + vec2(1e-4)) * 2.8) / (2.0 * satHalf) + 0.5, 0.001, 0.999);
      vec3 roofCol = texture2D(satBase, probeUv).rgb;
      float roofWarm = roofCol.r - (roofCol.g * 0.55 + roofCol.b * 0.45);
      vec2 tangent=normalize(vec2(n.z,-n.x));
      if(tangent.x<-.001 || (abs(tangent.x)<.001 && tangent.y<0.)) tangent=-tangent;
      float u=dot(localPoint.xz,tangent);
      float floors=max(1.,floor(h/3.0+.5)), v=y*floors/h;
      vec2 bay=vec2(u/3.25,v), f=fract(bay);
      vec2 aa=clamp(fwidth(bay),vec2(.002),vec2(.13));
      vec2 opening=smoothstep(vec2(.18,.26)-aa,vec2(.18,.26)+aa,f)*(1.-smoothstep(vec2(.82,.83)-aa,vec2(.82,.83)+aa,f));
      float window=opening.x*opening.y*(1.-smoothstep(h-.42,h-.18,y))*smoothstep(.85,1.25,y);
      float variation=noiseCell(floor(bay));
      vec3 warmStucco = mix(vec3(.82,.76,.66), vec3(.78,.70,.58), clamp(roofWarm * 8.0, 0.0, 1.0));
      vec3 dado = roofWarm > 0.035 ? vec3(.52,.38,.32) : vec3(.48,.47,.45);
      vec3 plaster=mix(dado, warmStucco, smoothstep(3.1, 3.4, y));
      plaster*=1.-.13*stripe(v+.025,1.,.065);
      plaster*=mix(0.62, 1.0, smoothstep(0.0, 3.6, y));
      vec3 glass=mix(vec3(.09,.12,.15),vec3(.28,.38,.44),f.y*.55+variation*.45);
      glass*=mix(1.,.48,smoothstep(.74,.85,f.y));
      float frame=max(stripe(u-1.625,3.25,.065),stripe(v-.66,1.,.025));
      glass=mix(glass,vec3(.22,.24,.25),frame);
      diffuseColor.rgb=mix(plaster,glass,window);
      diffuseColor.rgb=mix(diffuseColor.rgb,mix(vec3(.56,.55,.52), roofCol, 0.35),1.-smoothstep(.19,.36,h-y));
    }
  `, { satBase, satHalf });
}
export function groundMaterial(texture, satUniforms) {
  const satBase = satUniforms?.baseMap || { value: texture };
  const satHalf = satUniforms?.halfWidth || { value: 5400 };
  return surface(0xffffff, 'ground', `
    vec2 p=localPoint.xz;
    vec3 sat = texture2D(satBase, clamp(p / (2.0 * satHalf) + 0.5, 0.001, 0.999)).rgb;
    vec3 land=texture2D(groundCover,p/10800.+.5).rgb;
    vec2 scaled=p*2.7;
    vec2 cell=floor(scaled), blend=fract(scaled); blend=blend*blend*(3.-2.*blend);
    float grain=mix(mix(noiseCell(cell),noiseCell(cell+vec2(1.,0.)),blend.x),mix(noiseCell(cell+vec2(0.,1.)),noiseCell(cell+1.),blend.x),blend.y)-.5;
    float speckle=(noiseCell(floor(p*16.))-.5)*(1.-smoothstep(.035,.12,max(fwidth(p.x),fwidth(p.y))));
    vec3 stone=mix(vec3(.44,.42,.38),vec3(.56,.54,.49),land.b);
    vec3 grass=mix(vec3(.13,.22,.10),vec3(.26,.35,.18),land.b);
    vec3 synth=mix(stone,grass,smoothstep(.08,.48,land.r));
    synth=mix(synth,vec3(.11,.22,.20),land.g);
    diffuseColor.rgb=mix(synth, sat, 0.78)*(1.+.11*grain+.08*speckle);
  `, { groundCover: { value: texture }, satBase, satHalf });
}
export function roadMaterial(path) {
  return surface(0xffffff, path ? 'footpaths' : 'roads', path ? `
    vec2 p=localPoint.xz; float seam=max(stripe(p.x,.9,.022),stripe(p.y,.6,.022));
    diffuseColor.rgb=mix(vec3(.49,.46,.41),vec3(.35,.33,.29),seam);
  ` : `
    vec2 p=localPoint.xz; float grain=(noiseCell(floor(p*8.))-.5)*(1.-smoothstep(.06,.19,max(fwidth(p.x),fwidth(p.y))));
    diffuseColor.rgb=vec3(.17,.18,.19)*(1.+.10*grain);
  `, {}, { transparent: true, opacity: path ? 0.72 : 0.84, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
}

// Pair vertical endpoints using the two real vertices on a wall triangle's upright edge.
export function prepareFacade(geo) {
  if (geo.hasAttribute('limits')) return;
  const pos=geo.attributes.position, ids=geo.index.array;
  const bounds=new Float32Array(pos.count*2);
  for(let i=0;i<ids.length;i+=3){
    for(let k=0;k<3;k++){
      const a=ids[i+k],b=ids[i+(k+1)%3];
      if(pos.getX(a)!==pos.getX(b)||pos.getZ(a)!==pos.getZ(b)||pos.getY(a)===pos.getY(b))continue;
      const lo=Math.min(pos.getY(a),pos.getY(b)),hi=Math.max(pos.getY(a),pos.getY(b));
      bounds[a*2]=bounds[b*2]=lo;
      bounds[a*2+1]=bounds[b*2+1]=hi;
    }
  }
  geo.setAttribute('limits',new T.BufferAttribute(bounds,2));
  geo.computeVertexNormals();
}
