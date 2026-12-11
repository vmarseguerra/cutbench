'use strict';

let profileEngine;
let joineryScope;
const profileLabel = value => value.charAt(0).toUpperCase() + value.slice(1);
const nativeJoint = 'tab-slot';
const foldColor = '#883fb1';
const profileName = () => $('joint-profile').value;

function initProfileOptions() {
  joineryScope = new paper.PaperScope();
  joineryScope.setup([1, 1]);
  profileEngine = makeJoineryGeometry(joineryScope);
  $('joint-profile').replaceChildren(new Option('Tab & slot', nativeJoint), ...profileEngine.profiles.map(({name}) => new Option(profileLabel(name), name)));
  $('joint-profile').onchange = () => { renderProfileOptions(); drawJointPreview(); };
  $('joinery-parameters').oninput = drawJointPreview;
  renderProfileOptions();
}

function parameterLimits(name) {
  if (name === 'hook count') return [1, 12, 1, ''];
  if (name === 'interior angle') return [30, 330, 'any', '°'];
  if (name === 'flap angle') return [5, 90, 'any', '°'];
  if (name === 'tolerance' || name === 'slack') return [-50, 50, 'any', 'mm'];
  return [/^(finger width|insert width|interlocking width|hole spacing)$/.test(name) ? .1 : 0, 1000, 'any', 'mm'];
}

function renderProfileOptions() {
  const profile = profileEngine.profiles.find(({name}) => name === profileName());
  $('tab-parameters').hidden = $('tab-parameter-help').hidden = Boolean(profile);
  $('joinery-parameters').hidden = !profile;
  const fields = Object.entries(profile?.param || {}).map(([name, value]) => {
    const [min, max, step, unit] = parameterLimits(name);
    const field = document.createElement('label');
    const input = document.createElement('input');
    field.textContent = `${profileLabel(name)}${unit ? ` (${unit})` : ''}`;
    Object.assign(input, {type: 'number', min, max, step, value, required: true});
    input.dataset.parameter = name;
    field.append(input);
    return field;
  });
  $('joinery-parameters').replaceChildren(...fields);
}

function profileParameters(length) {
  const inputs = [...$('joinery-parameters').querySelectorAll('input')];
  if (inputs.some(input => !input.validity.valid || !Number.isFinite(input.valueAsNumber))) throw new Error('Enter valid profile dimensions.');
  const params = Object.fromEntries(inputs.map(input => [input.dataset.parameter, input.valueAsNumber]));
  const span = length - (params['offset start'] || 0) - (params['offset end'] || 0);
  const spacing = params['joint spacing'] || 0;
  const width = params['finger width'] ? params['finger width'] * 2 : params['insert width'] || params['interlocking width'];
  const minimum = profileName().startsWith('loop insert') ? width + 2 * spacing : width;
  if (span <= 0 || (minimum && span < minimum)) throw new Error('This edge is too short for the profile settings.');
  if ((width && span / width > 500) || (params['hole diameter'] > 0 && length / params['hole spacing'] > 500)) throw new Error('Increase spacing to use at most 500 repetitions per edge.');
  if (params['finger width'] && Math.abs(params.tolerance) >= params['finger width']) throw new Error('Tolerance must be smaller than the finger width.');
  return params;
}

function paperEdge(edge, reverse) {
  const {segments} = edge.contour.outline;
  const before = segments[(edge.index + segments.length - 1) % segments.length].a;
  const after = segments[(edge.index + 1) % segments.length].b;
  const project = local => {
    const point = transformedPoint(edge.contour.matrix, local);
    const x = point.x - edge.a.x, y = point.y - edge.a.y;
    const along = x * edge.dx + y * edge.dy;
    return xy(reverse ? edge.length - along : along, x * edge.nx + y * edge.ny);
  };
  return {length: edge.length, before: project(reverse ? after : before), after: project(reverse ? before : after)};
}

// Follow the upstream outline fragments end to end. Closed loops and leftover
// slits stay separate, so the original edge never overlaps a replacement cut.
function splitProfilePaths(paths, length, reverse) {
  const epsilon = .005;
  const start = xy(0, 0), end = xy(length, 0);
  const segments = paths.filter(path => path.segments.length > 1 && path.length > 1e-8);
  if (segments.some(path => path.segments.some(segment => [segment.point,segment.handleIn,segment.handleOut].some(point => !Number.isFinite(point.x) || !Number.isFinite(point.y))))) {
    throw new Error('The profile produced invalid geometry. Adjust the settings.');
  }
  const openings = segments.filter(path => !path.closed && distance(path.firstSegment.point, path.lastSegment.point) > epsilon);
  const endpoint = (path, backwards) => (backwards ? path.lastSegment : path.firstSegment).point;
  const ordered = [];
  const remaining = new Set(openings);
  let position = start;
  while (remaining.size && distance(position, end) > epsilon) {
    const match = [...remaining].find(path => distance(endpoint(path, false), position) < epsilon || distance(endpoint(path, true), position) < epsilon);
    if (!match) break;
    const backwards = distance(endpoint(match, false), position) >= epsilon;
    ordered.push({path: match, backwards});
    remaining.delete(match);
    position = endpoint(match, !backwards);
  }
  if (ordered.length && distance(position, end) > epsilon) throw new Error('The generated outline does not connect. Adjust the profile settings.');
  const boundary = new Set(ordered.map(item => item.path));
  const chain = reverse ? [...ordered].reverse().map(({path, backwards}) => ({path, backwards: !backwards})) : ordered;
  return {chain, cuts: segments.filter(path => !boundary.has(path))};
}

function paperCommands(path, reverse, convert, move) {
  const points = reverse ? [...path.segments].reverse() : [...path.segments];
  const number = n => Number(n.toFixed(7));
  const coords = point => { const p = convert(point); return `${number(p.x)} ${number(p.y)}`; };
  const result = [];
  if (move) result.push(`M${coords(points[0].point)}`);
  const count = path.closed ? points.length : points.length - 1;
  for (let i = 0; i < count; i++) {
    const a = points[i], b = points[(i + 1) % points.length];
    const ha = reverse ? a.handleIn : a.handleOut, hb = reverse ? b.handleOut : b.handleIn;
    result.push(ha.x || ha.y || hb.x || hb.y ? `C${coords(a.point.add(ha))} ${coords(b.point.add(hb))} ${coords(b.point)}` : `L${coords(b.point)}`);
  }
  if (path.closed) result.push('Z');
  return result.join(' ');
}

function profileSide(edge, paths, folds, reverse) {
  const {chain, cuts} = splitProfilePaths(paths, edge.length, reverse);
  const world = point => edgePoint(edge, reverse ? edge.length - point.x : point.x, point.y);
  const local = point => transformedPoint(edge.contour.inverse, world(point));
  const extra = (paths, fold) => paths.map(path => ({fold, world: paperCommands(path, false, world, true), local: paperCommands(path, false, local, true)}));
  return {edge, geometry: chain.map(({path, backwards}, index) => paperCommands(path, backwards, world, index === 0)).join(' '),
    replacement: chain.map(({path, backwards}) => paperCommands(path, backwards, local, false)).join(' '),
    extras: [...extra(cuts, false), ...extra(folds, true)]};
}

function planJoineryProfile() {
  const [a, b] = jointEdges;
  if (Math.abs(a.length - b.length) > Math.min(a.length, b.length) * .01) throw new Error('Choose edges within 1% of the same length for this profile.');
  const params = profileParameters(Math.min(a.length, b.length));
  const [reverseA, reverseB] = jointDirectionInputs.map(input => input.checked);
  joineryScope.activate();
  joineryScope.project.activeLayer.removeChildren();
  try {
    const result = profileEngine.generate(profileName(), params, [paperEdge(a, reverseA), paperEdge(b, reverseB)]);
    const sides = [profileSide(a, result.returnA, result.returnAFold || [], reverseA), profileSide(b, result.returnB, result.returnBFold || [], reverseB)];
    if (!sides.some(side => side.replacement || side.extras.length)) throw new Error('The profile produced no cuts.');
    return {sides, name: profileLabel(profileName())};
  } catch (error) {
    if (error instanceof TypeError || error instanceof RangeError) throw new Error('The profile could not fit these settings. Adjust the dimensions.');
    throw error;
  } finally {
    joineryScope.project.activeLayer.removeChildren();
  }
}

function paintProfileOverlay(plan, overlay) {
  plan.sides.forEach((side, index) => {
    if (side.geometry) overlay.append(svg('path', {d: side.geometry, class: `joint-edge ${index ? 'slot-edge' : ''}`}));
    for (const path of side.extras) overlay.append(svg('path', {d: path.world, class: `joint-edge ${path.fold ? 'profile-fold' : (index ? 'slot-edge' : '')}`}));
  });
}

function applyJoineryProfile(plan) {
  remember();
  hidden.delete('#0000ff');
  hidden.delete(foldColor);
  for (const side of plan.sides) {
    const {edge} = side;
    parts = parts.map(part => part.id !== edge.contour.partId ? part : replaceJointOutline(part, edge.contour.route, shape => {
      const transform = shape.getAttribute('transform');
      const additions = side.extras.map(({local, fold}) => {
        const color = fold ? foldColor : '#0000ff';
        const path = svg('path', {d: local, fill: 'none', stroke: color, 'stroke-width': '0.2', 'vector-effect': 'non-scaling-stroke'});
        if (transform) path.setAttribute('transform', transform);
        path.dataset.layer = color;
        path.dataset.paint = 'stroke';
        return path;
      });
      shape.after(...additions);
      if (side.replacement) shape.replaceWith(spliceOutline(edge, side.replacement));
    }));
  }
  setSelection(parts.filter(part => plan.sides.some(side => side.edge.contour.partId === part.id)));
  setEditorTool('select');
  render();
  status(`Applied ${plan.name}.`);
}
