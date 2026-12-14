/** Human labels for elements (breadcrumbs, outline, animations). */
const NAMES: Record<string, string> = {
  g: 'Group', a: 'Link', svg: 'SVG', textPath: 'Text path', linearGradient: 'Linear gradient', radialGradient: 'Radial gradient',
  clipPath: 'Clip path', foreignObject: 'Foreign object', animateTransform: 'Animate transform', animateMotion: 'Animate motion',
};

export function tagLabel(tag: string): string {
  return NAMES[tag] ?? tag.charAt(0).toUpperCase() + tag.slice(1);
}

export function elementLabel(el: Element, root: Element): string {
  if (el === root) return 'SVG';
  if (el.id) return `#${el.id}`;
  return tagLabel(el.localName);
}
