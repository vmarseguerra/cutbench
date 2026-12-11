'use strict';

const $ = id => document.getElementById(id);
const svgNS = 'http://www.w3.org/2000/svg';
const canvas = $('canvas');
const partLayer = $('parts');
const selected = new Set();
const hidden = new Set();
const undoStack = [];
const redoStack = [];
const rows = new Map();
let closeNameEditor;
const art = new Map();
let parts = [];
let sourceNames = [];
let sheet = {width: 300, height: 230};
let camera = {x: 150, y: 115, zoom: 1};
let view = {x: 0, y: 0, width: 300, height: 230, scale: 1};
let nextId = 0;
let drag;
let spaceHeld = false;
let pendingImports = Promise.resolve();
let cursorPoint;
let labelBoxesColors = false;
let customLayerNames = new Map();

function svg(tag, attributes = {}) {
  const element = document.createElementNS(svgNS, tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  return element;
}

const identity = () => new DOMMatrix();
const translate = (x, y) => identity().translate(x, y);
const matrixString = m => `matrix(${[m.a, m.b, m.c, m.d, m.e, m.f].join(' ')})`;
const displayNumber = n => Number(n.toFixed(3));
const newPart = (name, node, matrix = identity(), children = null) => ({id: ++nextId, name, node, matrix, children});
const activeParts = () => parts.filter(part => selected.has(part.id));
const setSelection = items => { selected.clear(); items.forEach(item => selected.add(item.id)); };
const emptyBounds = () => ({x: 0, y: 0, width: 0, height: 0});

function status(message, error = false) {
  $('status').textContent = message;
  $('status').dataset.error = error;
}

function union(boxes) {
  if (!boxes.length) return emptyBounds();
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (const box of boxes) {
    left = Math.min(left, box.x);
    top = Math.min(top, box.y);
    right = Math.max(right, box.x + box.width);
    bottom = Math.max(bottom, box.y + box.height);
  }
  return {x: left, y: top, width: right - left, height: bottom - top};
}

const selectionBounds = () => union(activeParts().map(part => art.get(part.id).box));

function saveState() {
  return {parts, sheet, sourceNames, labelBoxesColors, customLayerNames, selected: [...selected], hidden: [...hidden]};
}

function remember(state = saveState()) {
  undoStack.push(state);
  if (undoStack.length > 40) undoStack.shift();
  redoStack.length = 0;
}

function restore(from, to) {
  if (!from.length) return;
  to.push(saveState());
  const state = from.pop();
  ({parts, sheet, sourceNames, labelBoxesColors, customLayerNames} = state);
  setSelection(parts.filter(part => state.selected.includes(part.id)));
  hidden.clear();
  state.hidden.forEach(color => hidden.add(color));
  render();
}

// Only geometry and local presentation attributes are copied to the live SVG.
const shapes = new Set(['g', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'text', 'tspan']);
const metadata = new Set(['title', 'desc', 'metadata', 'defs', 'namedview']);
const activeTags = new Set(['script', 'foreignObject', 'a', 'animate', 'animateMotion', 'animateTransform', 'set']);
const geometry = new Set(['d', 'points', 'x', 'y', 'x1', 'x2', 'y1', 'y2', 'dx', 'dy', 'width', 'height', 'cx', 'cy', 'r', 'rx', 'ry', 'transform', 'rotate', 'textLength', 'lengthAdjust', 'pathLength']);
const presentation = new Set(['fill', 'stroke', 'stroke-width', 'stroke-dasharray', 'stroke-dashoffset', 'stroke-linecap', 'stroke-linejoin', 'stroke-miterlimit', 'stroke-opacity', 'fill-opacity', 'fill-rule', 'opacity', 'paint-order', 'vector-effect', 'color', 'font-size', 'font-family', 'font-weight', 'font-style', 'text-anchor', 'dominant-baseline', 'alignment-baseline', 'baseline-shift', 'letter-spacing', 'word-spacing', 'visibility', 'display']);
const unsupportedProperties = ['filter', 'clip-path', 'mask', 'marker', 'marker-start', 'marker-mid', 'marker-end'];
const boxesPalette = {'#000000': 'Outer cuts', '#0000ff': 'Inner cuts', '#00ff00': 'Engraving', '#ff0000': 'Reference / help'};
const workshopPalette = {'#24304b': 'Panel outlines', '#1864c3': 'Inner cuts', '#128160': 'Engraving'};
const colorReader = document.createElement('canvas').getContext('2d');

function normalizeColor(color) {
  if (!color || color.toLowerCase() === 'none' || !CSS.supports('color', color)) return '';
  colorReader.fillStyle = '#000000';
  colorReader.fillStyle = color;
  return colorReader.fillStyle;
}

function copyPresentation(source, target) {
  const style = new Map((source.getAttribute('style') || '').split(';').map(rule => {
    const colon = rule.indexOf(':');
    return [rule.slice(0, colon).trim().toLowerCase(), rule.slice(colon + 1).trim().replace(/\s*!important\s*$/i, '')];
  }));
  for (const key of unsupportedProperties) {
    const value = style.get(key) || source.getAttribute(key);
    if (value && value !== 'none') throw new Error(`Unsupported SVG property: ${key}. Convert effects to plain geometry first.`);
  }
  for (const name of presentation) {
    const value = style.get(name) || source.getAttribute(name);
    if (!value) continue;
    if (/url\s*\(/i.test(value)) throw new Error('SVG references such as gradients and patterns are unsupported. Use solid colors.');
    if (CSS.supports(name, value) && !/var\s*\(/i.test(value)) target.setAttribute(name, value);
  }
  if (style.has('transform') && style.get('transform') !== 'none') throw new Error('Convert CSS transforms to SVG transforms before importing.');
}

function paintFor(element, inherited) {
  const paint = {...inherited};
  for (const key of ['color', 'fill', 'stroke']) {
    const value = element.getAttribute(key);
    if (value && !['inherit', 'unset'].includes(value)) paint[key] = value;
  }
  return paint;
}

function copyGeometry(source, inherited) {
  const tag = source.localName;
  if (metadata.has(tag)) return null;
  if (activeTags.has(tag)) throw new Error(`Unsupported SVG element: <${tag}>. Open a file with plain vector geometry.`);
  if (!shapes.has(tag)) throw new Error(`Unsupported SVG element: <${tag}>. Convert it to paths before importing.`);
  const target = svg(tag);
  for (const {name, value} of source.attributes) {
    if (!geometry.has(name)) continue;
    if (value.includes('%')) throw new Error('Use fixed coordinates for SVG geometry before importing.');
    target.setAttribute(name, value);
  }
  copyPresentation(source, target);
  const paint = paintFor(target, inherited);
  if (tag !== 'g' && (tag !== 'tspan' || ['fill', 'stroke', 'color'].some(key => target.hasAttribute(key)))) {
    const paintKey = paint.stroke !== 'none' ? 'stroke' : 'fill';
    const value = paint[paintKey];
    const layer = normalizeColor(value.toLowerCase() === 'currentcolor' ? paint.color : value);
    if (layer) {
      target.dataset.layer = layer;
      target.dataset.paint = paintKey;
    }
  }
  for (const child of source.childNodes) {
    if (child.nodeType === Node.ELEMENT_NODE) {
      const safe = copyGeometry(child, paint);
      if (safe) target.append(safe);
    } else if (child.nodeType === Node.TEXT_NODE && (tag === 'text' || tag === 'tspan')) {
      target.append(document.createTextNode(child.nodeValue));
    }
  }
  return tag === 'g' && !target.children.length ? null : target;
}

function physicalLength(value) {
  const match = value?.trim().match(/^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)(mm|cm|in|pt|pc|q|px)?$/i);
  if (!match) return null;
  const fractions = {mm: 1, cm: 10, in: 25.4, pt: 25.4 / 72, pc: 25.4 / 6, q: .25, px: 25.4 / 96};
  const result = Number(match[1]) * fractions[match[2]?.toLowerCase() || 'px'];
  return result > 0 && Number.isFinite(result) ? result : null;
}

function svgViewport(root) {
  const vb = root.getAttribute('viewBox')?.trim().split(/[\s,]+/).map(Number);
  const px = 25.4 / 96;
  let width = physicalLength(root.getAttribute('width'));
  let height = physicalLength(root.getAttribute('height'));
  const assumedSize = !width && !height;
  if (!vb) {
    if (!width || !height) throw new Error('This SVG needs a viewBox or an explicit width and height.');
    return {width, height, matrix: identity().scale(px), assumedSize};
  }
  if (vb.length !== 4 || vb.some(value => !Number.isFinite(value)) || vb[2] <= 0 || vb[3] <= 0) throw new Error('Invalid SVG viewBox.');
  const [x, y, w, h] = vb;
  width ||= height ? height * w / h : w * px;
  height ||= width * h / w;
  let sx = width / w, sy = height / h, ox = 0, oy = 0;
  const [align, sizing] = (root.getAttribute('preserveAspectRatio') || 'xMidYMid meet').replace(/^defer\s+/, '').trim().split(/\s+/);
  if (align !== 'none') {
    sx = sy = sizing === 'slice' ? Math.max(sx, sy) : Math.min(sx, sy);
    ox = (width - w * sx) * (align.includes('xMin') ? 0 : align.includes('xMax') ? 1 : .5);
    oy = (height - h * sy) * (align.includes('YMin') ? 0 : align.includes('YMax') ? 1 : .5);
  }
  return {width, height, matrix: translate(ox, oy).scale(sx, sy).translate(-x, -y), assumedSize};
}

function parseSvg(markup) {
  const root = new DOMParser().parseFromString(markup, 'image/svg+xml').documentElement;
  if (root.localName !== 'svg') throw new Error('This file is not a valid SVG.');
  if ([...root.getElementsByTagNameNS('*', 'style')].length) throw new Error('Inline SVG stylesheets are unsupported. Export with presentation attributes or inline styles.');
  const dimensions = svgViewport(root);
  if (dimensions.width > 100000 || dimensions.height > 100000) throw new Error('SVG page exceeds the 100,000 mm workspace limit.');
  const boxes = /^Boxes\.py\b/i.test(root.querySelector('title')?.textContent?.trim() || '') ||
    [...root.children].some(child => /^p-\d+$/.test(child.id));
  const rootStyle = svg('g');
  copyPresentation(root, rootStyle);
  if (root.hasAttribute('transform')) rootStyle.setAttribute('transform', root.getAttribute('transform'));
  const paint = paintFor(rootStyle, {fill: '#000000', stroke: 'none', color: '#000000'});
  const imported = [];
  for (const child of root.children) {
    const geometryNode = copyGeometry(child, paint);
    if (!geometryNode) continue;
    const wrapper = rootStyle.cloneNode();
    wrapper.append(geometryNode);
    const name = child.getAttribute('aria-label') || child.getAttribute('inkscape:label') || child.id || `Part ${imported.length + 1}`;
    imported.push(newPart(name, wrapper, dimensions.matrix));
  }
  if (!imported.length) throw new Error('No supported vector parts found.');
  const importedNames = new Map();
  try {
    const labels = JSON.parse(root.getAttribute('data-cutbench-layers') || '[]');
    if (Array.isArray(labels)) {
      for (const pair of labels) {
        if (Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string') {
          const color = normalizeColor(pair[0]);
          const name = pair[1].trim().slice(0, 80);
          if (color && name) importedNames.set(color, name);
        }
      }
    }
  } catch { /* Hand-authored files may omit or contain invalid optional names. */ }
  return {...dimensions, parts: imported, boxes, importedNames};
}

function appendSvg(result, name) {
  const existing = parts.map(part => art.get(part.id).box);
  for (const part of result.parts) renderPart(part);
  const added = union(result.parts.map(part => art.get(part.id).box));
  const offset = existing.length ? existing.reduce((right, box) => Math.max(right, box.x + box.width), -Infinity) + 5 - added.x : 0;
  const incoming = result.parts.map(part => ({...part, matrix: translate(offset, 0).multiply(part.matrix)}));
  parts = [...parts, ...incoming];
  sourceNames = [...sourceNames, name];
  labelBoxesColors ||= result.boxes;
  customLayerNames = new Map([...result.importedNames, ...customLayerNames]);
  for (const part of incoming) {
    const entry = art.get(part.id);
    entry.motion.setAttribute('transform', matrixString(part.matrix));
    syncBounds(entry);
  }
}

function queueImports(entries) {
  const pending = Promise.allSettled(entries.map(async ({name, read}) => ({name, result: parseSvg(await read())})));
  pendingImports = pendingImports.then(async () => {
    const results = await pending;
    const failures = [];
    let added = 0;
    let assumedSize = false;
    for (const [index, item] of results.entries()) {
      if (item.status === 'rejected') {
        failures.push(`${entries[index].name}: ${item.reason.message}`);
        continue;
      }
      if (!added) remember();
      const {result, name} = item.value;
      appendSvg(result, name);
      added += result.parts.length;
      assumedSize ||= result.assumedSize;
    }
    if (added) {
      selected.clear();
      render();
      fit();
    }
    const message = added ? `Added ${added} ${added === 1 ? 'part' : 'parts'}.${assumedSize ? ' Assumed 96 DPI for SVGs without a physical size.' : ''}` : '';
    status([message, ...failures].filter(Boolean).join(' '), failures.length > 0);
  });
}

function openFiles(files) {
  if (!files.length) return;
  queueImports(Array.from(files, file => ({name: file.name, read: () => file.text()})));
}

function renderPart(part) {
  const host = svg('g', {'data-part': part.id});
  const motion = svg('g', {transform: matrixString(part.matrix)});
  const geometryNode = part.node.cloneNode(true);
  for (const item of geometryNode.querySelectorAll('[data-layer]')) {
    if (hidden.has(item.dataset.layer)) item.dataset.hidden = 'true';
  }
  motion.append(geometryNode);
  host.append(motion);
  partLayer.append(host);
  const entry = {host, motion};
  art.set(part.id, entry);
  syncBounds(entry);
}

function syncBounds(entry) {
  const {x, y, width, height} = entry.host.getBBox();
  entry.box = {x, y, width, height};
}

function renderSheet() {
  for (const node of [$('sheet'), $('grid')]) {
    node.setAttribute('width', sheet.width);
    node.setAttribute('height', sheet.height);
  }
  $('sheet-w').value = sheet.width;
  $('sheet-h').value = sheet.height;
  $('grid').style.display = $('show-grid').checked ? '' : 'none';
  for (const [id, step] of [['minor-grid', +$('grid-step').value], ['major-grid', +$('grid-step').value * 5]]) {
    const pattern = $(id);
    pattern.setAttribute('width', step);
    pattern.setAttribute('height', step);
    pattern.querySelector('path').setAttribute('d', `M${step} 0H0V${step}`);
    const fill = pattern.querySelector('rect');
    if (fill) {
      fill.setAttribute('width', step);
      fill.setAttribute('height', step);
    }
  }
}

function render() {
  closeNameEditor?.();
  renderSheet();
  partLayer.replaceChildren();
  art.clear();
  for (const part of parts) renderPart(part);
  $('source').textContent = sourceNames.length > 1 ? `${sourceNames.length} SVG files` : sourceNames[0] || 'No SVG files added';
  $('source').title = sourceNames.join(', ');
  $('empty-sheet').hidden = parts.length > 0;
  $('part-count').textContent = parts.length;
  rows.clear();
  $('part-list').replaceChildren();
  for (const part of parts) {
    const button = document.createElement('button');
    const marker = document.createElement('span');
    const label = document.createElement('span');
    marker.className = 'part-marker';
    label.textContent = part.name;
    button.className = 'part-entry';
    button.title = part.name;
    button.append(marker, label);
    button.onclick = event => { selectPart(part.id, event.shiftKey || event.ctrlKey || event.metaKey); };
    rows.set(part.id, button);
    $('part-list').append(inlineName(button, 'part', part.name, name => {
      parts = parts.map(item => item.id === part.id ? {...item, name} : item);
      label.textContent = button.title = name;
    }));
  }
  renderLayers();
  if (editorTool === 'joint') resetJoint();
  renderSelection();
}

function renderSelection() {
  const items = activeParts();
  const count = items.length;
  const bounds = selectionBounds();
  $('outlines').replaceChildren();
  for (const part of parts) {
    const chosen = selected.has(part.id);
    rows.get(part.id)?.setAttribute('aria-pressed', String(chosen));
    if (chosen) drawOutline(art.get(part.id).box);
  }
  if (count > 1) drawOutline(bounds, 'combined');
  $('selection-count').textContent = count;
  const measurements = {'pos-x': bounds.x, 'pos-y': bounds.y, 'sel-w': bounds.width, 'sel-h': bounds.height};
  for (const [id, value] of Object.entries(measurements)) {
    $(id).disabled = !count || (id === 'sel-w' || id === 'sel-h') && value === 0;
    $(id).value = count ? displayNumber(value) : '';
  }
  for (const id of ['delete', 'rotate', 'duplicate', 'export-selection']) $(id).disabled = !count;
  $('group').disabled = count < 2;
  $('ungroup').disabled = !items.some(part => part.children?.length || groupWrappers(part.node));
  for (const id of ['select-all', 'export', 'pack']) $(id).disabled = !parts.length;
  $('undo').disabled = !undoStack.length;
  $('redo').disabled = !redoStack.length;
  renderRecolor(items);
  refreshTextEditor(items);
  renderResizeHandles(bounds);
}

function renderResizeHandles(bounds) {
  const overlay = $('resize-handles');
  overlay.replaceChildren();
  if (editorTool !== 'select' || !selected.size || bounds.width <= 0 || bounds.height <= 0) return;
  const size = 10 / view.scale;
  for (const [corner, dx, dy] of [['nw', 0, 0], ['ne', 1, 0], ['sw', 0, 1], ['se', 1, 1]]) {
    overlay.append(svg('rect', {x: bounds.x + dx * bounds.width - size / 2,
      y: bounds.y + dy * bounds.height - size / 2, width: size, height: size, 'data-corner': corner}));
  }
}

function beginResize(base, corner) {
  const {x, y, width, height} = selectionBounds();
  const east = corner.endsWith('e'), south = corner.startsWith('s');
  return {...base, mode: 'resize', before: saveState(),
    anchor: {x: x + (east ? 0 : width), y: y + (south ? 0 : height)},
    vector: {x: east ? width : -width, y: south ? height : -height}, changed: false};
}

function resizeAt(current, shift) {
  const {anchor, vector, start, before} = drag;
  const dx = vector.x + current.x - start.x, dy = vector.y + current.y - start.y;
  const min = .01;
  let sx = Math.max(min / Math.abs(vector.x), dx / vector.x);
  let sy = Math.max(min / Math.abs(vector.y), dy / vector.y);
  if ($('proportional').checked !== shift) {
    const scale = (dx * vector.x + dy * vector.y) / (vector.x ** 2 + vector.y ** 2);
    sx = sy = Math.max(min / Math.abs(vector.x), min / Math.abs(vector.y), scale);
  }
  drag.changed = sx !== 1 || sy !== 1;
  parts = before.parts;
  transformItems(translate(anchor.x, anchor.y).scale(sx, sy).translate(-anchor.x, -anchor.y));
}

function drawOutline(box, className = '') {
  $('outlines').append(svg('rect', {x: box.x, y: box.y, width: box.width || 1 / view.scale, height: box.height || 1 / view.scale, class: className}));
}

function nameIcon(symbol, title, type = 'button') {
  const button = document.createElement('button');
  button.type = type;
  button.className = 'name-icon';
  const icon = svg('svg', {'aria-hidden': 'true'});
  icon.append(svg('use', {href: `#${symbol}`}));
  button.append(icon);
  button.title = title;
  button.setAttribute('aria-label', title);
  return button;
}

function inlineName(display, kind, currentName, update) {
  const row = document.createElement('div');
  row.className = 'inline-name';
  const pencil = nameIcon('pencil-icon', `Rename ${kind} ${currentName}`);
  row.append(display, pencil);
  pencil.onclick = () => {
    closeNameEditor?.();
    const form = document.createElement('form');
    form.className = 'inline-name-editor';
    const input = document.createElement('input');
    input.value = currentName;
    input.maxLength = 80;
    input.setAttribute('aria-label', `${kind === 'part' ? 'Part or group' : 'Color layer'} name`);
    input.oninput = () => input.setCustomValidity('');
    const save = nameIcon('check-icon', `Save ${kind} name`, 'submit');
    const close = () => {
      form.remove();
      display.hidden = pencil.hidden = false;
      if (closeNameEditor === close) closeNameEditor = undefined;
    };
    closeNameEditor = close;
    form.onkeydown = event => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      event.preventDefault();
      close();
      pencil.focus();
    };
    form.onsubmit = event => {
      event.preventDefault();
      const name = input.value.trim();
      if (!name) {
        input.setCustomValidity('Enter a name.');
        input.reportValidity();
        return;
      }
      if (name !== currentName) {
        remember();
        update(name);
        currentName = name;
        pencil.title = `Rename ${kind} ${name}`;
        pencil.setAttribute('aria-label', pencil.title);
        renderSelection();
        status(`Renamed ${kind} to ${name}.`);
      }
      close();
      pencil.focus();
    };
    display.hidden = pencil.hidden = true;
    form.append(input, save);
    row.append(form);
    input.focus();
    input.select();
  };
  return row;
}

function renderLayers() {
  const colors = new Set(parts.flatMap(part => [...part.node.querySelectorAll('[data-layer]')].map(node => node.dataset.layer)));
  $('layers').replaceChildren();
  for (const [index, color] of [...colors].entries()) {
    const row = document.createElement('div');
    const toggle = document.createElement('input');
    const swatch = document.createElement('label');
    const title = document.createElement('label');
    row.className = 'layer';
    toggle.type = 'checkbox';
    toggle.id = `layer-toggle-${index}`;
    toggle.checked = !hidden.has(color);
    swatch.className = 'swatch';
    swatch.style.backgroundColor = color;
    swatch.htmlFor = title.htmlFor = toggle.id;
    swatch.setAttribute('aria-hidden', 'true');
    title.className = 'layer-title';
    title.textContent = layerName(color);
    toggle.setAttribute('aria-label', title.textContent);
    row.title = color;
    toggle.onchange = () => {
      if (toggle.checked) hidden.delete(color);
      else hidden.add(color);
      renderRecolor(activeParts());
      for (const item of partLayer.querySelectorAll('[data-layer]')) {
        if (item.dataset.layer === color) item.toggleAttribute('data-hidden', !toggle.checked);
      }
      if (editorTool === 'joint') resetJoint();
    };
    row.append(toggle, swatch, inlineName(title, 'layer', title.textContent, name => {
      customLayerNames = new Map(customLayerNames).set(color, name);
      title.textContent = name;
      toggle.setAttribute('aria-label', name);
    }));
    $('layers').append(row);
  }
}

function layerName(color) {
  return customLayerNames.get(color) || (color === foldColor ? 'Joint folds' : (labelBoxesColors ? boxesPalette[color] : workshopPalette[color]) || color);
}

function renderRecolor(items) {
  const filter = $('from-color');
  const previous = filter.value;
  const geometry = items.flatMap(part => [...part.node.querySelectorAll('[data-layer]')]);
  const colors = new Set(geometry.map(shape => shape.dataset.layer));
  const options = ['', ...colors];
  if (options.join('|') !== [...filter.options].map(option => option.value).join('|') || [...filter.options].slice(1).some(option => option.text !== layerName(option.value))) {
    filter.replaceChildren(new Option('All colors', ''), ...[...colors].map(color => new Option(layerName(color), color)));
    if (colors.has(previous)) filter.value = previous;
  }
  const matches = geometry.filter(shape => !filter.value || shape.dataset.layer === filter.value);
  filter.disabled = $('new-color').disabled = $('recolor').disabled = !matches.length;
  $('color-feedback').textContent = matches.length ? `Apply to ${matches.length} selected ${matches.length === 1 ? 'element' : 'elements'}.` : 'Select parts with a color to recolor.';
}

function selectPart(id, multiple) {
  if (!multiple) selected.clear();
  if (multiple && selected.has(id)) selected.delete(id);
  else selected.add(id);
  renderSelection();
}

function transformItems(matrix, ids = selected) {
  parts = parts.map(part => ids.has(part.id) ? {...part, matrix: matrix.multiply(part.matrix)} : part);
  for (const part of parts) {
    if (!ids.has(part.id)) continue;
    const entry = art.get(part.id);
    entry.motion.setAttribute('transform', matrixString(part.matrix));
    syncBounds(entry);
  }
  if (editorTool === 'joint') resetJoint();
  renderSelection();
}

function editSelection(matrix) {
  if (!selected.size) return;
  remember();
  transformItems(matrix);
}

function updateCamera() {
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!width || !height) return;
  const scale = camera.zoom;
  view = {width: width / scale, height: height / scale, x: camera.x - width / scale / 2, y: camera.y - height / scale / 2, scale};
  canvas.setAttribute('viewBox', `${view.x} ${view.y} ${view.width} ${view.height}`);
  $('zoom-level').textContent = `${Math.round(scale / (96 / 25.4) * 100)}%`;
  drawRuler($('ruler-x'), true, view.x, width, scale);
  drawRuler($('ruler-y'), false, view.y, height, scale);
  renderCursor();
  renderResizeHandles(selectionBounds());
  if (editorTool === 'joint') paintJointOverlay();
}

function drawRuler(ruler, horizontal, start, pixels, scale) {
  const basis = 65 / scale;
  const power = 10 ** Math.floor(Math.log10(basis));
  const major = ([1, 2, 5, 10].find(value => value * power >= basis)) * power;
  const minor = major / 5;
  const path = [];
  const labels = [];
  for (let index = Math.ceil(start / minor); index * minor <= start + pixels / scale; index++) {
    const mm = index * minor;
    const position = Math.round((mm - start) * scale) + .5;
    const main = index % 5 === 0;
    path.push(horizontal ? `M${position} 26v-${main ? 8 : 4}` : `M31 ${position}h-${main ? 8 : 4}`);
    if (main) {
      const label = horizontal ? svg('text', {x: position + 2, y: 13}) : svg('text', {x: 4, y: position - 2});
      label.textContent = Number(mm.toFixed(4));
      labels.push(label);
    }
  }
  ruler.replaceChildren(svg('path', {d: path.join(' ')}), ...labels);
}

function fit() {
  const target = union([{x: 0, y: 0, ...sheet}, ...parts.map(part => art.get(part.id).box)]);
  camera = {x: target.x + target.width / 2, y: target.y + target.height / 2, zoom: Math.min((canvas.clientWidth - 48) / target.width, (canvas.clientHeight - 48) / target.height)};
  camera.zoom = Math.max(.0001, camera.zoom);
  updateCamera();
  for (const entry of art.values()) syncBounds(entry);
  renderSelection();
}

function point(event) {
  const box = canvas.getBoundingClientRect();
  return {x: view.x + (event.clientX - box.left) / view.scale, y: view.y + (event.clientY - box.top) / view.scale};
}

function zoom(factor, anchor) {
  const scale = Math.min(256, Math.max(.0001, camera.zoom * factor));
  if (anchor) {
    camera.x = anchor.x + (camera.x - anchor.x) * camera.zoom / scale;
    camera.y = anchor.y + (camera.y - anchor.y) * camera.zoom / scale;
  }
  camera.zoom = scale;
  updateCamera();
}

function duplicate() {
  const items = activeParts();
  if (!items.length) return;
  remember();
  const boxes = parts.map(part => art.get(part.id).box);
  const occupied = boxes.map(box => rect(box.x, box.y, box.width, box.height));
  const {x, y, width, height} = selectionBounds();
  const gap = 5;
  const candidates = [[width + gap, 0], [0, height + gap], [-width - gap, 0], [0, -height - gap]];
  const allBounds = union(boxes);
  const [dx, dy] = candidates.find(([dx, dy]) => {
    const candidate = rect(x + dx, y + dy, width, height);
    return candidate.x >= 0 && candidate.y >= 0 && candidate.right <= sheet.width && candidate.bottom <= sheet.height &&
      occupied.every(box => !overlaps(candidate, box));
  }) || [allBounds.x + allBounds.width + gap - x, 0];
  const copies = items.map(part => newPart(`${part.name} copy`, part.node, translate(dx, dy).multiply(part.matrix), part.children));
  parts = [...parts, ...copies];
  setSelection(copies);
  render();
  const copyBounds = selectionBounds();
  if (copyBounds.x < view.x || copyBounds.y < view.y || copyBounds.x + copyBounds.width > view.x + view.width || copyBounds.y + copyBounds.height > view.y + view.height) fit();
}

function removeSelection() {
  if (!selected.size) return;
  remember();
  parts = parts.filter(part => !selected.has(part.id));
  selected.clear();
  render();
}

function wrapArt(part) {
  const element = svg('g', {transform: matrixString(part.matrix)});
  element.append(part.node.cloneNode(true));
  return element;
}

function groupSelection() {
  const items = activeParts();
  if (items.length < 2) return;
  remember();
  const node = svg('g');
  items.forEach(item => node.append(wrapArt(item)));
  const group = newPart(`Group (${items.length})`, node, identity(), items);
  const index = parts.findIndex(part => selected.has(part.id));
  parts = parts.filter(part => !selected.has(part.id));
  parts.splice(index, 0, group);
  setSelection([group]);
  render();
}

function groupWrappers(node) {
  const wrappers = [];
  let current = node;
  while (current?.localName === 'g') {
    wrappers.push(current);
    if (current.children.length > 1) return wrappers;
    current = current.firstElementChild;
  }
  return null;
}

function ungroupSelection() {
  if ($('ungroup').disabled) return;
  remember();
  const nextSelection = [];
  parts = parts.flatMap(part => {
    if (!selected.has(part.id)) return [part];
    const wrappers = groupWrappers(part.node);
    let next = [part];
    if (part.children) {
      next = part.children.map(child => newPart(child.name, child.node, part.matrix.multiply(child.matrix), child.children));
    } else if (wrappers) {
      next = [...wrappers.at(-1).children].map((child, index) => {
        const node = wrappers.reduceRight((content, wrapper) => {
          const copy = wrapper.cloneNode(false);
          copy.append(content);
          return copy;
        }, child.cloneNode(true));
        return newPart(`${part.name} · ${index + 1}`, node, part.matrix);
      });
    }
    nextSelection.push(...next);
    return next;
  });
  setSelection(nextSelection);
  render();
}

function recolorPart(part, filter, color) {
  if (part.children) {
    const children = part.children.map(child => recolorPart(child, filter, color));
    const node = svg('g');
    children.forEach(child => node.append(wrapArt(child)));
    return {...part, node, children};
  }
  const node = part.node.cloneNode(true);
  for (const shape of node.querySelectorAll('[data-layer]')) {
    if (filter && shape.dataset.layer !== filter) continue;
    shape.setAttribute(shape.dataset.paint, color);
    shape.dataset.layer = color;
  }
  return {...part, node};
}

function rect(x, y, width, height) {
  return {x, y, width, height, right: x + width, bottom: y + height};
}

function overlaps(a, b) {
  return a.x < b.right && a.right > b.x && a.y < b.bottom && a.bottom > b.y;
}

function removeFromFreeRectangles(free, blocked) {
  const remaining = free.flatMap(area => {
    if (!overlaps(area, blocked)) return [area];
    return [rect(area.x, area.y, blocked.x - area.x, area.height),
      rect(blocked.right, area.y, area.right - blocked.right, area.height),
      rect(area.x, area.y, area.width, blocked.y - area.y),
      rect(area.x, blocked.bottom, area.width, area.bottom - blocked.bottom)];
  }).filter(area => area.width > 0 && area.height > 0);
  return remaining.filter((candidate, i) => !remaining.some((area, j) =>
    j !== i && area.x <= candidate.x && area.y <= candidate.y && area.right >= candidate.right && area.bottom >= candidate.bottom &&
    (j < i || area.x !== candidate.x || area.y !== candidate.y || area.right !== candidate.right || area.bottom !== candidate.bottom)));
}

function arrange() {
  const gap = $('gap').valueAsNumber;
  const margin = $('margin').valueAsNumber;
  if (!(gap >= 0 && margin >= 0 && margin * 2 < Math.min(sheet.width, sheet.height))) {
    status('Enter a nonnegative gap and a margin that fits the sheet.', true);
    return;
  }
  const rotationAllowed = $('allow-rotate').checked;
  const items = selected.size ? activeParts() : parts;
  const movable = new Set(items.map(item => item.id));
  const boxes = items.map(item => ({item, ...art.get(item.id).box}));
  boxes.sort((a, b) => Math.max(b.width, b.height) - Math.max(a.width, a.height) || b.width * b.height - a.width * a.height);
  // Pack in sheet coordinates measured upward from the lower-left corner.
  const footprint = (x, y, width, height) => rect(x, y, Math.max(width, .001) + gap, Math.max(height, .001) + gap);
  let free = [rect(margin, margin, sheet.width - margin * 2 + gap, sheet.height - margin * 2 + gap)];
  const occupied = [];
  for (const item of parts) {
    if (movable.has(item.id)) continue;
    const {x, y, width, height} = art.get(item.id).box;
    const area = footprint(x, sheet.height - y - height, width, height);
    occupied.push(area);
    free = removeFromFreeRectangles(free, area);
  }
  const placements = new Map();
  for (const box of boxes) {
    let best;
    for (const area of free) {
      const orientations = [{w: box.width, h: box.height, rotated: false}];
      if (rotationAllowed && box.width !== box.height) orientations.push({w: box.height, h: box.width, rotated: true});
      for (const orientation of orientations) {
        const candidate = footprint(area.x, area.y, orientation.w, orientation.h);
        if (candidate.right > area.right || candidate.bottom > area.bottom || occupied.some(other => overlaps(candidate, other))) continue;
        if (!best || area.y < best.area.y || area.y === best.area.y && area.x < best.area.x) {
          best = {...orientation, area, candidate};
        }
      }
    }
    if (!best) {
      status(`“${box.item.name}” couldn’t fit. Try a larger sheet, a smaller gap, or fewer parts.`, true);
      return;
    }
    occupied.push(best.candidate);
    free = removeFromFreeRectangles(free, best.candidate);
    const x = best.area.x, y = sheet.height - best.area.y - best.h;
    const movement = best.rotated ? translate(x + box.height, y).rotate(90).translate(-box.x, -box.y) : translate(x - box.x, y - box.y);
    placements.set(box.item.id, movement.multiply(box.item.matrix));
  }
  remember();
  parts = parts.map(part => placements.has(part.id) ? {...part, matrix: placements.get(part.id)} : part);
  selected.clear();
  render();
  fit();
  status(`Arranged ${items.length} ${items.length === 1 ? 'part' : 'parts'} on the sheet.`);
}

function saveSvg(selectionOnly) {
  const items = selectionOnly ? activeParts() : parts;
  if (!items.length) return;
  const padded = items.map(part => {
    const {x, y, width, height} = art.get(part.id).box;
    return {x: x - 1, y: y - 1, width: width + 2, height: height + 2};
  });
  const viewport = union(selectionOnly ? padded : [{x: 0, y: 0, ...sheet}, ...padded]);
  const {x, y, width, height} = viewport;
  const root = svg('svg', {width: `${width}mm`, height: `${height}mm`, viewBox: `${x} ${y} ${width} ${height}`});
  const colors = new Set(items.flatMap(part => [...part.node.querySelectorAll('[data-layer]')].map(shape => shape.dataset.layer)));
  const labels = [...customLayerNames].filter(([color]) => colors.has(color));
  if (labels.length) root.setAttribute('data-cutbench-layers', JSON.stringify(labels));
  items.forEach(part => {
    const element = wrapArt(part);
    element.setAttribute('aria-label', part.name);
    for (const shape of element.querySelectorAll('[data-layer]')) {
      shape.removeAttribute('data-layer');
      shape.removeAttribute('data-paint');
    }
    root.append(element);
  });
  const content = '<?xml version="1.0" encoding="UTF-8"?>\n' + new XMLSerializer().serializeToString(root);
  const url = URL.createObjectURL(new Blob([content], {type: 'image/svg+xml'}));
  const link = document.createElement('a');
  const stem = (sourceNames.length === 1 ? sourceNames[0] : 'Cutbench').replace(/\.svg$/i, '').replace(/[^\p{L}\p{N}._-]+/gu, '-');
  link.href = url;
  link.download = `${stem}-${selectionOnly ? 'selection' : 'layout'}.svg`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
  const expanded = !selectionOnly && (width > sheet.width || height > sheet.height);
  status(`Exported ${items.length} ${items.length === 1 ? 'part' : 'parts'}${expanded ? ' · SVG page expanded to include the artwork.' : '.'}`);
}

function renderCursor() {
  const guides = $('cursor-guides');
  const visible = Boolean(cursorPoint && $('show-guides').checked);
  guides.setAttribute('visibility', visible ? 'visible' : 'hidden');
  if (!cursorPoint) {
    $('cursor').textContent = '— mm';
    return;
  }
  const current = point(cursorPoint);
  $('cursor').textContent = `X ${displayNumber(current.x)} · Y ${displayNumber(current.y)} mm`;
  if (visible) guides.setAttribute('d', `M${view.x} ${current.y}h${view.width} M${current.x} ${view.y}v${view.height}`);
}

function onPointerDown(event) {
  if (drag || (event.button !== 0 && event.button !== 1)) return;
  event.preventDefault();
  canvas.focus({preventScroll: true});
  const start = point(event);
  const base = {pointer: event.pointerId, start, clientX: event.clientX, clientY: event.clientY, moved: false};
  if (spaceHeld || event.button === 1) {
    drag = {...base, mode: 'pan', camera: {...camera}};
  } else if (editorTool !== 'select') {
    if (!startEditorAction(base)) return;
  } else if (event.target.dataset.corner) {
    drag = beginResize(base, event.target.dataset.corner);
  } else {
    const directHit = Number(event.target.closest('[data-part]')?.dataset.part);
    const pad = 3 / view.scale;
    const partId = directHit || parts.findLast(part => {
      const box = art.get(part.id).box;
      return start.x >= box.x - pad && start.x <= box.x + box.width + pad && start.y >= box.y - pad && start.y <= box.y + box.height + pad;
    })?.id;
    const multiple = event.shiftKey || event.ctrlKey || event.metaKey;
    if (!partId) {
      drag = {...base, mode: 'marquee', previous: [...selected], multiple};
      if (!multiple) { selected.clear(); renderSelection(); }
    } else {
      if (multiple || !selected.has(partId)) selectPart(partId, multiple);
      if (!selected.has(partId)) return;
      drag = {...base, mode: 'move', partId, multiple, bounds: selectionBounds(), before: saveState(), dx: 0, dy: 0};
    }
  }
  canvas.setPointerCapture(event.pointerId);
}

function marqueeBounds(start, end) {
  return rect(Math.min(start.x, end.x), Math.min(start.y, end.y), Math.abs(start.x - end.x), Math.abs(start.y - end.y));
}

function onPointerMove(event) {
  cursorPoint = {clientX: event.clientX, clientY: event.clientY};
  renderCursor();
  if (!drag || drag.pointer !== event.pointerId) {
    if (editorTool === 'joint') hoverJoint(point(event));
    return;
  }
  if (!drag.moved && Math.hypot(event.clientX - drag.clientX, event.clientY - drag.clientY) < 3) return;
  drag.moved = true;
  const current = point(event);
  if (drag.mode === 'pan') {
    camera.x = drag.camera.x - (event.clientX - drag.clientX) / camera.zoom;
    camera.y = drag.camera.y - (event.clientY - drag.clientY) / camera.zoom;
    updateCamera();
    return;
  }
  if (drag.mode === 'resize') {
    resizeAt(current, event.shiftKey);
    return;
  }
  if (drag.mode === 'draw') {
    previewDrawing(drag.start, current);
    return;
  }
  if (drag.mode === 'marquee') {
    const bounds = marqueeBounds(drag.start, current);
    const overlay = $('marquee');
    for (const key of ['x', 'y', 'width', 'height']) overlay.setAttribute(key, bounds[key]);
    overlay.setAttribute('visibility', 'visible');
    return;
  }
  let dx = current.x - drag.start.x, dy = current.y - drag.start.y;
  if ($('snap').checked) {
    const step = +$('grid-step').value;
    dx = Math.round((drag.bounds.x + dx) / step) * step - drag.bounds.x;
    dy = Math.round((drag.bounds.y + dy) / step) * step - drag.bounds.y;
  }
  transformItems(translate(dx - drag.dx, dy - drag.dy));
  drag.dx = dx;
  drag.dy = dy;
}

function onPointerEnd(event) {
  if (!drag || drag.pointer !== event.pointerId) return;
  const cancelled = event.type === 'pointercancel';
  if (drag.mode === 'resize') {
    if (cancelled) { parts = drag.before.parts; render(); }
    else if (drag.changed) { remember(drag.before); renderSelection(); }
  } else if (drag.mode === 'draw') {
    $('tool-overlay').replaceChildren();
    if (!cancelled && drag.moved) finishDrawing(drag.start, point(event));
  } else if (drag.mode === 'marquee') {
    $('marquee').setAttribute('visibility', 'hidden');
    if (cancelled || drag.multiple) drag.previous.forEach(id => selected.add(id));
    if (!cancelled && drag.moved) {
      const range = marqueeBounds(drag.start, point(event));
      for (const part of parts) {
        const {x, y, width, height} = art.get(part.id).box;
        if (overlaps(range, rect(x, y, width, height))) selected.add(part.id);
      }
    }
    renderSelection();
  } else if (drag.mode === 'move') {
    if (cancelled) {
      parts = drag.before.parts;
      render();
    } else if (drag.dx || drag.dy) {
      remember(drag.before);
      renderSelection();
    } else if (!drag.moved && !drag.multiple) {
      selectPart(drag.partId, false);
    }
  }
  drag = undefined;
}

$('open').onclick = () => $('file').click();
$('file').onchange = event => {
  openFiles(event.target.files);
  event.target.value = '';
};
$('load-sample').onclick = () => queueImports([{name: 'HingeBox.svg', read: async () => {
  const response = await fetch('hingebox.svg');
  if (!response.ok) throw new Error('The HingeBox sample couldn’t be loaded.');
  return response.text();
}}]);
$('workshop').onclick = () => queueImports([{name: 'Workshop sample', read: () => $('workshop-sample').textContent}]);
$('export').onclick = () => saveSvg(false);
$('export-selection').onclick = () => saveSvg(true);
$('duplicate').onclick = duplicate;
$('delete').onclick = removeSelection;
$('group').onclick = groupSelection;
$('ungroup').onclick = ungroupSelection;
$('fit').onclick = fit;
$('pack').onclick = arrange;
$('zoom-in').onclick = () => zoom(1.25);
$('zoom-out').onclick = () => zoom(.8);
$('undo').onclick = () => restore(undoStack, redoStack);
$('redo').onclick = () => restore(redoStack, undoStack);
$('select-all').onclick = () => { setSelection(parts); renderSelection(); };
$('show-grid').onchange = renderSheet;
$('grid-step').onchange = renderSheet;
$('show-guides').onchange = renderCursor;
$('sheet-preset').onclick = () => setSheet(200, 300);

function setSheet(width, height) {
  if (width === sheet.width && height === sheet.height) return;
  remember();
  sheet = {width, height};
  renderSheet();
  fit();
}
$('from-color').onchange = () => renderRecolor(activeParts());
$('recolor').onclick = () => {
  const filter = $('from-color').value;
  const color = $('new-color').value;
  const matches = activeParts().flatMap(part => [...part.node.querySelectorAll('[data-layer]')]);
  const changed = matches.filter(shape => (!filter || shape.dataset.layer === filter) && shape.dataset.layer !== color);
  if (!changed.length) {
    status('The targeted elements already use this color.');
    return;
  }
  remember();
  hidden.delete(color);
  parts = parts.map(part => selected.has(part.id) ? recolorPart(part, filter, color) : part);
  render();
  status(`Recolored ${changed.length} ${changed.length === 1 ? 'element' : 'elements'} to ${layerName(color)}.`);
};
$('rotate').onclick = () => {
  const {x, y, width, height} = selectionBounds();
  const cx = x + width / 2, cy = y + height / 2;
  editSelection(translate(cx, cy).rotate(90).translate(-cx, -cy));
};
for (const [id, key] of [['sheet-w', 'width'], ['sheet-h', 'height']]) {
  $(id).onchange = () => {
    const value = $(id).valueAsNumber;
    if ($(id).validity.valid && value >= 1 && value <= 100000 && value !== sheet[key]) {
      setSheet(key === 'width' ? value : sheet.width, key === 'height' ? value : sheet.height);
    } else {
      $(id).value = sheet[key];
    }
  };
}
for (const [id, key] of [['pos-x', 'x'], ['pos-y', 'y'], ['sel-w', 'width'], ['sel-h', 'height']]) {
  $(id).onchange = () => {
    const value = $(id).valueAsNumber;
    const box = selectionBounds();
    if (!Number.isFinite(value) || Math.abs(value) > 100000 || value === displayNumber(box[key]) ||
      (key === 'width' || key === 'height') && (value <= 0 || !box[key])) {
      renderSelection();
      return;
    }
    if (key === 'x' || key === 'y') {
      editSelection(translate(key === 'x' ? value - box.x : 0, key === 'y' ? value - box.y : 0));
    } else {
      const scale = value / box[key];
      const lock = $('proportional').checked;
      editSelection(translate(box.x, box.y).scale(key === 'width' || lock ? scale : 1, key === 'height' || lock ? scale : 1).translate(-box.x, -box.y));
    }
  };
}
canvas.addEventListener('pointerdown', onPointerDown);
canvas.addEventListener('pointermove', onPointerMove);
canvas.addEventListener('pointerup', onPointerEnd);
canvas.addEventListener('pointercancel', onPointerEnd);
canvas.addEventListener('pointerleave', () => {
  cursorPoint = undefined;
  renderCursor();
  if (editorTool === 'joint') hoverJoint(null);
});
canvas.addEventListener('wheel', event => { event.preventDefault(); zoom(event.deltaY < 0 ? 1.12 : 1 / 1.12, point(event)); }, {passive: false});
window.addEventListener('keydown', event => {
  if (event.target.closest?.('input, select, textarea, [contenteditable]:not([contenteditable=false])')) return;
  const key = event.key.toLowerCase();
  if (key === ' ' && !event.target.closest?.('button')) { event.preventDefault(); spaceHeld = true; }
  else if (key === 'escape') {
    if (editorTool !== 'select') setEditorTool('select');
    else { selected.clear(); renderSelection(); }
  }
  else if (!event.ctrlKey && !event.metaKey && !event.altKey && ['d', 'r', 'l', 'c', 'j'].includes(key) && !event.repeat) {
    event.preventDefault();
    if (key === 'd') duplicate();
    else setEditorTool({r: 'rect', l: 'line', c: 'circle', j: 'joint'}[key]);
  } else if (key === 'delete' || key === 'del' || key === 'suppr' || key === 'backspace') { event.preventDefault(); removeSelection(); }
  else if ((event.ctrlKey || event.metaKey) && key === 'z') {
    event.preventDefault();
    if (event.shiftKey) restore(redoStack, undoStack);
    else restore(undoStack, redoStack);
  } else if ((event.ctrlKey || event.metaKey) && key === 'd') {
    event.preventDefault(); duplicate();
  } else if ((event.ctrlKey || event.metaKey) && key === 'a') {
    event.preventDefault(); setSelection(parts); renderSelection();
  }
});
window.addEventListener('keyup', event => { if (event.key === ' ') spaceHeld = false; });
window.addEventListener('blur', () => { spaceHeld = false; });
window.addEventListener('dragover', event => {
  if (!event.dataTransfer.types.includes('Files')) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'copy';
  document.body.classList.add('dropping');
});
window.addEventListener('dragleave', event => {
  if (!event.relatedTarget) document.body.classList.remove('dropping');
});
window.addEventListener('drop', event => {
  if (!event.dataTransfer.files.length) return;
  event.preventDefault();
  document.body.classList.remove('dropping');
  openFiles(event.dataTransfer.files);
});
initEditorTools();
new ResizeObserver(updateCamera).observe(canvas);
render();
fit();
