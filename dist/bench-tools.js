'use strict';

let editorTool = 'select';
let textSelection;
let jointEdges = [];
let hoveredEdge;
let jointPlan;
let jointContours = [];
let jointDirectionInputs;

const drawingHints = {
  select: '',
  line: 'Drag from start to end.',
  rect: 'Drag between opposite corners.',
  circle: 'Drag from the center to set the radius.',
  text: 'Enter text, then click the sheet to place it.',
  joint: 'Click the tab edge, then the receiving edge on a second part.'
};

function initEditorTools() {
  $('drawing-tools').addEventListener('click', event => {
    const button = event.target.closest('[data-tool]');
    if (button) setEditorTool(button.dataset.tool);
  });
  jointDirectionInputs = [$('reverse-edge-a'), $('reverse-edge-b')];
  jointDirectionInputs.forEach(input => { input.onchange = drawJointPreview; });
  initProfileOptions();
  for (const input of $('tab-parameters').querySelectorAll('input')) input.addEventListener('input', drawJointPreview);
  $('reset-joint').onclick = resetJoint;
  $('apply-joint').onclick = applyJoint;
  $('update-text').onclick = updateText;
  setEditorTool('select');
}

function setEditorTool(tool) {
  editorTool = tool;
  canvas.dataset.tool = tool;
  for (const button of $('drawing-tools').querySelectorAll('[data-tool]')) {
    button.setAttribute('aria-pressed', String(button.dataset.tool === tool));
  }
  $('tool-hint').textContent = drawingHints[tool];
  $('text-options').hidden = tool !== 'text';
  $('joint-options').hidden = tool !== 'joint';
  if (drag?.mode === 'draw') drag = undefined;
  $('tool-overlay').replaceChildren();
  renderResizeHandles(selectionBounds());
  if (tool === 'joint') resetJoint();
  if (tool === 'text') {
    textSelection = undefined;
    refreshTextEditor(activeParts());
    $('text-content').focus();
  }
}

function snappedPoint(position) {
  if (!$('snap').checked) return position;
  const step = +$('grid-step').value;
  return {x: Math.round(position.x / step) * step, y: Math.round(position.y / step) * step};
}

function startEditorAction(base) {
  if (editorTool === 'joint') {
    pickJointEdge(base.start);
    return false;
  }
  if (editorTool === 'text') {
    const values = textValues();
    if (values) addDrawing('Text', makeText(snappedPoint(base.start), values));
    return false;
  }
  drag = {...base, mode: 'draw'};
  return true;
}

function makeDrawing(start, end) {
  const a = snappedPoint(start);
  const b = snappedPoint(end);
  if (editorTool === 'line' && distance(a, b) > .001) return svg('line', {x1: a.x, y1: a.y, x2: b.x, y2: b.y});
  if (editorTool === 'circle' && distance(a, b) > .001) return svg('circle', {cx: a.x, cy: a.y, r: distance(a, b)});
  if (editorTool === 'rect') {
    const {x, y, width, height} = marqueeBounds(a, b);
    if (width > .001 && height > .001) return svg('rect', {x, y, width, height});
  }
  return null;
}

function previewDrawing(start, end) {
  const shape = makeDrawing(start, end);
  $('tool-overlay').replaceChildren();
  if (!shape) return;
  shape.setAttribute('class', 'drawing-preview');
  $('tool-overlay').append(shape);
}

function finishDrawing(start, end) {
  const shape = makeDrawing(start, end);
  if (!shape) {
    status('Drag farther to create the shape.', true);
    return;
  }
  shape.setAttribute('fill', 'none');
  shape.setAttribute('stroke', '#000000');
  shape.setAttribute('stroke-width', '0.2');
  shape.dataset.layer = '#000000';
  shape.dataset.paint = 'stroke';
  addDrawing({line: 'Line', rect: 'Rectangle', circle: 'Circle'}[editorTool], shape);
}

function addDrawing(name, shape) {
  remember();
  hidden.delete(shape.dataset.layer);
  const wrapper = svg('g');
  wrapper.append(shape);
  const part = newPart(name, wrapper);
  parts = [...parts, part];
  setSelection([part]);
  render();
  status(`Added ${name.toLowerCase()}.`);
}

function textValues() {
  const text = $('text-content').value.trim();
  const size = $('text-size').valueAsNumber;
  if (!text || !$('text-size').validity.valid || !Number.isFinite(size)) {
    status('Enter text and a valid font size in the Text panel.', true);
    return null;
  }
  return {text, size};
}

function makeText(position, {text, size}) {
  const shape = svg('text', {x: position.x, y: position.y, 'font-size': size, 'font-family': 'sans-serif', fill: '#008000', stroke: 'none'});
  shape.textContent = text;
  shape.dataset.layer = '#008000';
  shape.dataset.paint = 'fill';
  return shape;
}

function plainText(part) {
  if (!part || part.children) return null;
  const geometry = [...part.node.querySelectorAll('path,rect,circle,ellipse,line,polyline,polygon,text')];
  return geometry.length === 1 && geometry[0].localName === 'text' && !geometry[0].children.length ? geometry[0] : null;
}

function refreshTextEditor(items) {
  if (editorTool !== 'text') return;
  const part = items.length === 1 ? items[0] : null;
  const text = plainText(part);
  $('update-text').hidden = !text;
  if (text && textSelection !== part) {
    $('text-content').value = text.textContent;
    const live = art.get(part.id)?.motion.querySelector('text');
    const size = live ? parseFloat(getComputedStyle(live).fontSize) * textScale(live) : 0;
    if (size > 0) $('text-size').value = displayNumber(size);
  }
  textSelection = text ? part : undefined;
}

function textScale(live) {
  const matrix = canvas.getScreenCTM().inverse().multiply(live.getScreenCTM());
  return Math.hypot(matrix.c, matrix.d) || 1;
}

function updateText() {
  const part = activeParts()[0];
  if (!plainText(part)) return;
  const values = textValues();
  if (!values) return;
  remember();
  const node = part.node.cloneNode(true);
  const text = node.querySelector('text');
  text.textContent = values.text;
  const live = art.get(part.id).motion.querySelector('text');
  text.setAttribute('font-size', values.size / textScale(live));
  parts = parts.map(item => item === part ? {...part, node} : item);
  render();
  status('Updated selected text.');
}

const jointTolerance = 1e-6;
const distance = (a, b) => Math.hypot(b.x - a.x, b.y - a.y);
const cross = (a, b, c) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
const pathNumber = /[a-zA-Z]|[+-]?(?:\d*\.\d+|\d+\.?)(?:e[+-]?\d+)?/gi;
const pathSize = {M: 2, L: 2, H: 1, V: 1, C: 6, Q: 4};
const xy = (x, y) => ({x, y});
const transformedPoint = (matrix, point) => xy(matrix.a * point.x + matrix.c * point.y + matrix.e, matrix.b * point.x + matrix.d * point.y + matrix.f);
const linearSegment = (a, b) => ({command: 'L', args: [b.x, b.y], a, b});

function polygonOutline(points) {
  if (points.length < 3) return null;
  return {start: points[0], segments: points.map((a, i) => linearSegment(a, points[(i + 1) % points.length]))};
}

function readOutline(element) {
  if (element.localName === 'rect') {
    if (element.rx.baseVal.value || element.ry.baseVal.value) return null;
    const x = element.x.baseVal.value, y = element.y.baseVal.value;
    const right = x + element.width.baseVal.value, bottom = y + element.height.baseVal.value;
    return polygonOutline([xy(x, y), xy(right, y), xy(right, bottom), xy(x, bottom)]);
  }
  if (element.localName === 'polygon') {
    const points = Array.from({length: element.points.numberOfItems}, (_, i) => element.points.getItem(i));
    return polygonOutline(points);
  }
  const source = element.getAttribute('d') || '';
  const tokens = source.match(pathNumber) || [];
  if (source.replace(pathNumber, '').replace(/[\s,]/g, '') || !/^[Mm]$/.test(tokens[0]) || tokens.length > 20000) return null;
  const segments = [];
  let a = xy(0, 0), start, command;
  for (let index = 0; index < tokens.length;) {
    if (/^[A-Za-z]$/.test(tokens[index])) command = tokens[index++];
    const type = command?.toUpperCase();
    if (type === 'Z') {
      if (index !== tokens.length || !start) return null;
      if (distance(a, start) > jointTolerance) segments.push(linearSegment(a, start));
      return segments.length >= 2 ? {start, segments} : null;
    }
    const relative = type !== command;
    const size = pathSize[type];
    if (!size || index + size > tokens.length) return null;
    const args = tokens.slice(index, index + size).map(Number);
    if (args.some(value => !Number.isFinite(value))) return null;
    index += size;
    if (type === 'H') {
      const b = xy(args[0] + (relative ? a.x : 0), a.y);
      segments.push(linearSegment(a, b));
      a = b;
    } else if (type === 'V') {
      const b = xy(a.x, args[0] + (relative ? a.y : 0));
      segments.push(linearSegment(a, b));
      a = b;
    } else {
      if (relative) for (let i = 0; i < args.length; i++) args[i] += i % 2 ? a.y : a.x;
      const b = xy(args.at(-2), args.at(-1));
      if (type === 'M') {
        if (start) return null;
        start = b;
        command = relative ? 'l' : 'L';
      } else {
        segments.push({command: type, args, a, b});
      }
      a = b;
    }
  }
  return start && segments.length >= 2 && distance(a, start) < jointTolerance ? {start, segments} : null;
}

function sampleSegment(segment, matrix) {
  if (segment.command === 'L') return [transformedPoint(matrix, segment.b)];
  const points = [segment.a];
  for (let i = 0; i < segment.args.length; i += 2) points.push(xy(segment.args[i], segment.args[i + 1]));
  return Array.from({length: 16}, (_, index) => {
    const t = (index + 1) / 16;
    let next = points;
    while (next.length > 1) next = next.slice(0, -1).map((a, i) => xy(a.x * (1 - t) + next[i + 1].x * t, a.y * (1 - t) + next[i + 1].y * t));
    return transformedPoint(matrix, next[0]);
  });
}

function outlineNodes(host) {
  return [...host.querySelectorAll('rect,polygon,path')].filter(shape =>
    shape.dataset.layer && !shape.hasAttribute('data-hidden') && getComputedStyle(shape).visibility === 'visible' && getComputedStyle(shape).display !== 'none');
}

function nodeRoute(shape, root) {
  const route = [];
  for (let node = shape; node !== root; node = node.parentElement) route.unshift([...node.parentElement.children].indexOf(node));
  return route;
}

function collectJointContours() {
  const screen = canvas.getScreenCTM();
  if (!screen) return [];
  const screenToSheet = screen.inverse();
  const result = [];
  for (const [partId, entry] of art) {
    for (const shape of outlineNodes(entry.motion)) {
      const outline = readOutline(shape);
      if (!outline) continue;
      const matrix = screenToSheet.multiply(shape.getScreenCTM());
      const inverse = matrix.inverse();
      if (!Number.isFinite(inverse.a)) continue;
      const poly = [transformedPoint(matrix, outline.start), ...outline.segments.flatMap(segment => sampleSegment(segment, matrix))];
      const area = poly.slice(1).reduce((sum, b, i) => sum + poly[i].x * b.y - poly[i].y * b.x, 0);
      if (Math.abs(area) < jointTolerance) continue;
      result.push({partId, shape, route: nodeRoute(shape, entry.motion.firstElementChild), outline, matrix, inverse, poly, area});
    }
  }
  return result;
}

function edgeAt(position) {
  let nearest;
  let minimum = 10 / view.scale;
  for (const contour of jointContours) {
    if (jointEdges.length === 1 && contour.partId === jointEdges[0].contour.partId) continue;
    for (const [index, segment] of contour.outline.segments.entries()) {
      if (segment.command !== 'L') continue;
      const a = transformedPoint(contour.matrix, segment.a), b = transformedPoint(contour.matrix, segment.b);
      const length = distance(a, b);
      if (length < jointTolerance) continue;
      const dx = (b.x - a.x) / length, dy = (b.y - a.y) / length;
      const along = Math.max(0, Math.min(length, (position.x - a.x) * dx + (position.y - a.y) * dy));
      const gap = distance(position, xy(a.x + dx * along, a.y + dy * along));
      if (gap > minimum) continue;
      minimum = gap;
      const inward = Math.sign(contour.area);
      nearest = {contour, index, a, b, length, dx, dy, nx: -dy * inward, ny: dx * inward};
    }
  }
  return nearest;
}

function resetJoint() {
  jointEdges = [];
  jointDirectionInputs.forEach(input => { input.checked = false; });
  hoveredEdge = undefined;
  jointContours = collectJointContours();
  drawJointPreview();
}

function hoverJoint(position) {
  if (jointEdges.length === 2) return;
  hoveredEdge = position ? edgeAt(position) : undefined;
  paintJointOverlay();
}

function pickJointEdge(position) {
  if (jointEdges.length === 2) {
    status('Apply the previewed joint or reset the selected edges first.');
    return;
  }
  jointContours = collectJointContours();
  const edge = edgeAt(position);
  if (!edge) {
    status(jointEdges.length ? 'Pick a straight edge on a different part.' : 'Pick a straight edge on a closed path, polygon, or rectangle.', true);
    return;
  }
  jointEdges.push(edge);
  hoveredEdge = undefined;
  drawJointPreview();
}

function edgePoint(edge, along, inward) {
  return xy(edge.a.x + edge.dx * along + edge.nx * inward, edge.a.y + edge.dy * along + edge.ny * inward);
}

function edgeBox(edge, from, to, near, far) {
  return [edgePoint(edge, from, near), edgePoint(edge, from, far), edgePoint(edge, to, far), edgePoint(edge, to, near)];
}

function inPolygon(point, vertices) {
  let inside = false;
  for (let index = 1; index < vertices.length; index++) {
    const a = vertices[index - 1], b = vertices[index];
    if ((a.y > point.y) !== (b.y > point.y) && point.x < (b.x - a.x) * (point.y - a.y) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

function edgesCross(a, b, c, d) {
  if (Math.max(a.x, b.x) < Math.min(c.x, d.x) - jointTolerance || Math.max(c.x, d.x) < Math.min(a.x, b.x) - jointTolerance ||
    Math.max(a.y, b.y) < Math.min(c.y, d.y) - jointTolerance || Math.max(c.y, d.y) < Math.min(a.y, b.y) - jointTolerance) return false;
  return cross(a, b, c) * cross(a, b, d) <= jointTolerance && cross(c, d, a) * cross(c, d, b) <= jointTolerance;
}

function outlineIntersects(box, poly, skipEdge) {
  for (let i = 1; i < poly.length; i++) {
    const a = poly[i - 1], b = poly[i];
    if (skipEdge && distance(a, skipEdge.a) < jointTolerance && distance(b, skipEdge.b) < jointTolerance) continue;
    if (box.some((point, index) => edgesCross(point, box[(index + 1) % box.length], a, b))) return true;
  }
  return false;
}

function otherGeometryOverlaps(edge, box) {
  const entry = art.get(edge.contour.partId);
  const screenToSheet = canvas.getScreenCTM().inverse();
  const slot = polygonBounds(box);
  for (const shape of entry.motion.querySelectorAll('rect,path,polygon,circle,ellipse,line,polyline')) {
    if (shape === edge.contour.shape || getComputedStyle(shape).display === 'none') continue;
    const {x, y, width, height} = shape.getBBox();
    const matrix = screenToSheet.multiply(shape.getScreenCTM());
    const outline = [xy(x, y), xy(x + width, y), xy(x + width, y + height), xy(x, y + height)];
    const bounds = polygonBounds(outline.map(point => transformedPoint(matrix, point)));
    if (overlaps(slot, bounds)) return true;
  }
  return false;
}

function polygonBounds(points) {
  const xs = points.map(point => point.x), ys = points.map(point => point.y);
  const x = Math.min(...xs), y = Math.min(...ys);
  return rect(x, y, Math.max(...xs) - x, Math.max(...ys) - y);
}

function planJoint() {
  const [male, female] = jointEdges;
  const values = ['thickness', 'width', 'count', 'setback', 'clearance'].map(id => $(`joint-${id}`));
  if (values.some(field => !field.validity.valid || !Number.isFinite(field.valueAsNumber))) throw new Error('Enter valid joint dimensions.');
  const [thickness, width, count, setback, clearance] = values.map(field => field.valueAsNumber);
  const span = Math.min(male.length, female.length);
  if (width + clearance >= span / count) throw new Error('The edges are too short. Use fewer or narrower tabs.');
  if (setback <= clearance / 2) throw new Error('Increase setback so the slots stay inside the receiving edge.');
  const tabs = [], slots = [];
  for (let index = 0; index < count; index++) {
    const offset = (index + .5) * span / count - span / 2;
    const tabCenter = male.length / 2 + offset * (jointDirectionInputs[0].checked ? -1 : 1);
    const slotCenter = female.length / 2 + offset * (jointDirectionInputs[1].checked ? -1 : 1);
    const tab = edgeBox(male, tabCenter - width / 2, tabCenter + width / 2, 0, -thickness);
    const slot = edgeBox(female, slotCenter - (width + clearance) / 2, slotCenter + (width + clearance) / 2,
      setback - clearance / 2, setback + thickness + clearance / 2);
    if (inPolygon(tab[1], male.contour.poly) || inPolygon(tab[2], male.contour.poly) || outlineIntersects(tab, male.contour.poly, male)) {
      throw new Error('A tab crosses the outline. Try another edge or narrower tabs.');
    }
    if (!slot.every(point => inPolygon(point, female.contour.poly)) || outlineIntersects(slot, female.contour.poly)) {
      throw new Error('A slot falls outside the receiving outline. Adjust the setback or tab size.');
    }
    if (otherGeometryOverlaps(female, slot)) throw new Error('A slot overlaps existing geometry. Try another edge or setback.');
    tabs.push(tab);
    slots.push(slot);
  }
  return {male, female, tabs, slots};
}

function openLine(a, b, className) {
  return svg('line', {x1: a.x, y1: a.y, x2: b.x, y2: b.y, class: className});
}

function pointString(points) {
  return points.map(point => `${point.x},${point.y}`).join(' ');
}

function labeledEdgeEnds(edge, index) {
  const reversed = jointDirectionInputs[index].checked;
  return reversed ? [edge.b, edge.a] : [edge.a, edge.b];
}

function paintJointDirections(overlay) {
  const ends = jointEdges.map(labeledEdgeEnds);
  if (ends.length === 2) {
    for (let i = 0; i < 2; i++) overlay.append(openLine(ends[0][i], ends[1][i], 'joint-connection'));
  }
  const radius = 8 / view.scale;
  for (const [index, points] of ends.entries()) {
    const edge = jointEdges[index];
    for (const [endpoint, point] of points.entries()) {
      const cx = point.x + edge.nx * radius * 1.65;
      const cy = point.y + edge.ny * radius * 1.65;
      const group = svg('g', {class: `joint-endpoint ${index ? 'joint-endpoint-b' : ''}`});
      const label = svg('text', {x: cx, y: cy, 'font-size': radius * 1.4, 'text-anchor': 'middle', 'dominant-baseline': 'central'});
      label.textContent = endpoint + 1;
      group.append(svg('circle', {cx, cy, r: radius}), label);
      overlay.append(group);
    }
  }
}

function paintJointOverlay() {
  const overlay = $('tool-overlay');
  overlay.replaceChildren();
  jointEdges.forEach((edge, index) => overlay.append(openLine(edge.a, edge.b, `joint-edge ${index ? 'slot-edge' : ''}`)));
  if (hoveredEdge) overlay.append(openLine(hoveredEdge.a, hoveredEdge.b, 'joint-edge edge-hover'));
  if (jointPlan?.sides) {
    paintProfileOverlay(jointPlan, overlay);
  } else if (jointPlan) {
    for (const polygon of jointPlan.tabs) overlay.append(svg('polygon', {points: pointString(polygon), class: 'joint-cut'}));
    for (const polygon of jointPlan.slots) overlay.append(svg('polygon', {points: pointString(polygon), class: 'joint-cut slot-cut'}));
  }
  paintJointDirections(overlay);
}

function drawJointPreview() {
  jointPlan = undefined;
  let note = jointEdges.length ? 'Now select the receiving edge.' : 'Select the edge where the tabs will protrude.';
  let error = false;
  if (jointEdges.length === 2) {
    try {
      jointPlan = profileName() === nativeJoint ? planJoint() : planJoineryProfile();
      note = jointPlan.sides ? `${jointPlan.name} ready to apply.` : `${jointPlan.tabs.length} ${jointPlan.tabs.length === 1 ? 'pair' : 'pairs'} ready to apply.`;
    } catch (problem) {
      note = problem.message;
      error = true;
    }
  }
  $('joint-feedback').textContent = note;
  $('joint-feedback').dataset.error = error;
  $('apply-joint').disabled = !jointPlan;
  $('reset-joint').disabled = !jointEdges.length;
  $('joint-pairing-help').hidden = jointEdges.length !== 2;
  jointDirectionInputs.forEach((input, index) => { input.disabled = !jointEdges[index]; });
  if (editorTool === 'joint') paintJointOverlay();
}

function spliceOutline(edge, replacement) {
  const {start, segments} = edge.contour.outline;
  const commands = segments.flatMap((segment, index) => {
    const original = `${segment.command}${segment.args.join(' ')}`;
    return index === edge.index ? [replacement, original] : [original];
  });
  const path = svg('path', {d: `M${start.x} ${start.y} ${commands.join(' ')} Z`});
  for (const {name, value} of edge.contour.shape.attributes) {
    if (presentation.has(name) || ['transform', 'data-layer', 'data-paint'].includes(name)) path.setAttribute(name, value);
  }
  return path;
}

function replaceJointOutline(part, route, update) {
  if (part.children) {
    const children = part.children.map((child, index) => index === route[0] ? replaceJointOutline(child, route.slice(2), update) : child);
    const node = svg('g');
    children.forEach(child => node.append(wrapArt(child)));
    return {...part, node, children};
  }
  const node = part.node.cloneNode(true);
  update(route.reduce((element, index) => element.children[index], node));
  return {...part, node};
}

function applyJoint() {
  if (!jointPlan) return;
  if (jointPlan.sides) { applyJoineryProfile(jointPlan); return; }
  const {male, female, tabs, slots} = jointPlan;
  const points = tabs.flat().map(point => transformedPoint(male.contour.inverse, point));
  const modified = spliceOutline(male, points.map(point => `L${point.x} ${point.y}`).join(' '));
  const cuts = slots.map(slot => {
    const local = slot.map(point => transformedPoint(female.contour.inverse, point));
    const shape = svg('polygon', {points: pointString(local), fill: 'none', stroke: '#0000ff', 'stroke-width': '0.2', 'vector-effect': 'non-scaling-stroke'});
    const transform = female.contour.shape.getAttribute('transform');
    if (transform) shape.setAttribute('transform', transform);
    shape.dataset.layer = '#0000ff';
    shape.dataset.paint = 'stroke';
    return shape;
  });
  remember();
  hidden.delete('#0000ff');
  parts = parts.map(part => {
    if (part.id === male.contour.partId) return replaceJointOutline(part, male.contour.route, shape => shape.replaceWith(modified));
    if (part.id === female.contour.partId) return replaceJointOutline(part, female.contour.route, shape => shape.after(...cuts));
    return part;
  });
  setSelection(parts.filter(part => [male.contour.partId, female.contour.partId].includes(part.id)));
  setEditorTool('select');
  render();
  status(`Added ${tabs.length} ${tabs.length === 1 ? 'tab and matching slot' : 'tabs and matching slots'}.`);
}
