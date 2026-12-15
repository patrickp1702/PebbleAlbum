<script setup lang="ts">
/**
 * Top toolbar — grouped icon buttons with tooltips; "⋮" flyouts for options:
 * history · snapping · group · transform · align/distribute · arrange ·
 * boolean ops · link (clone/unlink) · node tools (node tool only) · zoom · XML.
 */
import { computed } from 'vue';
import { useDocStore, isGraphic } from '@studio/stores/doc';
import IconBtn from '@studio/ui/IconBtn.vue';
import StudioIcon from '@studio/ui/StudioIcon.vue';
import Flyout from './Flyout.vue';
import { ed, zoomAt, fitView, setZoom, saveNudge } from './state';
import { run } from './shortcuts';
import {
  canGroup, canUngroup, flip, rotate90, convertToPath, canConvertToPath, flattenTransform, resetTransform,
  align, distribute, arrange, cloneLinked, unlink, canUnlink, duplicate, type AlignKind,
} from './ops';
import { booleanOp, canBoolean, type BoolOp } from './boolean';
import { setNodeType, deleteNodes, selectAllNodes } from './tools/node';
import { canSeparate, canBreakApart, separateSelection, breakApart } from './separate';

const doc = useDocStore();

const sel = computed(() => { void doc.rev; return doc.selection; });
const hasGraphic = computed(() => sel.value.some((e) => isGraphic(e)));
const multi = computed(() => sel.value.filter((e) => isGraphic(e)).length >= 2);
const st = computed(() => {
  void doc.rev; void doc.selection;
  return {
    separate: canSeparate(doc), breakApart: canBreakApart(doc),
    group: canGroup(doc), ungroup: canUngroup(doc), toPath: canConvertToPath(doc), bool: canBoolean(), unlink: canUnlink(doc),
    hasTransform: sel.value.some((e) => e.hasAttribute('transform')),
    distribute: sel.value.filter((e) => isGraphic(e)).length >= 3,
  };
});
const nodeSel = computed(() => { void ed.tick; return doc.tool === 'node' && ed.node.sel.length > 0; });
const zoomPct = computed(() => `${Math.round(doc.zoom * 100)}%`);

const ALIGN: { k: AlignKind; icon: string; label: string }[] = [
  { k: 'left', icon: 'ed-align-left', label: 'Align left' },
  { k: 'hcenter', icon: 'ed-align-hcenter', label: 'Align centre' },
  { k: 'right', icon: 'ed-align-right', label: 'Align right' },
  { k: 'top', icon: 'ed-align-top', label: 'Align top' },
  { k: 'vmiddle', icon: 'ed-align-vmiddle', label: 'Align middle' },
  { k: 'bottom', icon: 'ed-align-bottom', label: 'Align bottom' },
];
const BOOL: { k: BoolOp; icon: string; label: string }[] = [
  { k: 'union', icon: 'ed-union', label: 'Union' },
  { k: 'subtract', icon: 'ed-subtract', label: 'Subtract (front shapes from the back one)' },
  { k: 'intersect', icon: 'ed-intersect', label: 'Intersect' },
  { k: 'exclude', icon: 'ed-exclude', label: 'Exclude (XOR)' },
  { k: 'divide', icon: 'ed-divide', label: 'Divide into pieces' },
];
const alignHint = computed(() => (multi.value ? 'to the selection' : 'to the artboard'));
const setNudge = (k: 'small' | 'big', e: Event) => { const v = parseFloat((e.target as HTMLInputElement).value); if (v > 0) { ed.nudge[k] = v; saveNudge(); } };
const gridSize = (e: Event) => { const v = parseFloat((e.target as HTMLInputElement).value); if (v > 0) doc.snapping.gridSize = v; };
</script>

<template>
  <div class="h-10 flex items-center gap-0 px-1 bg-pebble-surface border-b border-pebble-border overflow-x-auto studio-scroll" data-top-toolbar>
    <!-- history -->
    <div class="tb-group">
      <IconBtn icon="undo" label="Undo" shortcut="⌘Z" :disabled="!doc.canUndo" data-cmd="undo" @click="run('undo')" />
      <IconBtn icon="redo" label="Redo" shortcut="⇧⌘Z" :disabled="!doc.canRedo" data-cmd="redo" @click="run('redo')" />
    </div>
    <!-- snapping -->
    <div class="tb-group">
      <IconBtn icon="magnet" label="Snapping" :active="doc.snapping.enabled" data-cmd="snap" @click="doc.snapping.enabled = !doc.snapping.enabled" />
      <Flyout label="Snapping options">
        <div class="w-56 space-y-1.5" data-snap-options>
          <div class="font-medium mb-1">Snap to</div>
          <label class="flex items-center gap-2"><input v-model="doc.snapping.grid" type="checkbox" /> Grid
            <input type="number" min="1" step="1" class="ml-auto w-16 h-6 px-1 rounded bg-pebble-bg border border-pebble-border" :value="doc.snapping.gridSize" @change="gridSize" />
          </label>
          <label class="flex items-center gap-2"><input v-model="doc.snapping.objects" type="checkbox" /> Other elements (edges, centres)</label>
          <label class="flex items-center gap-2"><input v-model="doc.snapping.guides" type="checkbox" /> Artboard edges and centre</label>
          <label class="flex items-center gap-2"><input v-model="doc.snapping.pixel" type="checkbox" /> Round to whole units</label>
          <div class="text-2xs text-pebble-text-off pt-1">Applies to move, resize, drawing and node drags.</div>
          <div class="font-medium pt-1.5">Arrow keys move by</div>
          <label class="flex items-center gap-2">Arrow <input type="number" min="0.01" step="0.5" class="ml-auto w-16 h-6 px-1 rounded bg-pebble-bg border border-pebble-border" :value="ed.nudge.small" data-nudge-small @change="setNudge('small', $event)" /></label>
          <label class="flex items-center gap-2">⇧ Arrow <input type="number" min="0.01" step="1" class="ml-auto w-16 h-6 px-1 rounded bg-pebble-bg border border-pebble-border" :value="ed.nudge.big" data-nudge-big @change="setNudge('big', $event)" /></label>
          <div class="flex items-center gap-2 pt-1.5">
            <span class="font-medium">Guides</span><span class="text-2xs text-pebble-text-off">drag from a ruler</span>
            <button type="button" class="ml-auto h-6 px-2 rounded border border-pebble-border text-pebble-text-dim hover:bg-pebble-hover disabled:opacity-40" :disabled="!ed.userGuides.length" data-clear-guides @click="ed.userGuides = []">Clear {{ ed.userGuides.length || '' }}</button>
          </div>
        </div>
      </Flyout>
    </div>
    <!-- group -->
    <div class="tb-group">
      <IconBtn icon="ed-group" label="Group" shortcut="⌘G" :disabled="!st.group" data-cmd="group" @click="run('group')" />
      <IconBtn icon="ed-ungroup" label="Ungroup" shortcut="⇧⌘G" :disabled="!st.ungroup" data-cmd="ungroup" @click="run('ungroup')" />
    </div>
    <!-- transform -->
    <div class="tb-group">
      <IconBtn icon="ed-flip-h" label="Flip horizontally" :disabled="!hasGraphic" data-cmd="flipH" @click="flip('h')" />
      <IconBtn icon="ed-flip-v" label="Flip vertically" :disabled="!hasGraphic" data-cmd="flipV" @click="flip('v')" />
      <IconBtn icon="ed-rot-ccw" label="Rotate 90° counter-clockwise" :disabled="!hasGraphic" data-cmd="rotCCW" @click="rotate90(-1)" />
      <IconBtn icon="ed-rot-cw" label="Rotate 90° clockwise" :disabled="!hasGraphic" data-cmd="rotCW" @click="rotate90(1)" />
      <Flyout label="More transform actions">
        <template #default="{ close }">
          <div class="w-56 flex flex-col" data-transform-options>
            <button type="button" class="tb-item" :disabled="!st.toPath" data-cmd="toPath" @click="convertToPath(); close()"><StudioIcon name="ed-to-path" :size="15" class="mr-2 text-pebble-text-dim" />Convert to path</button>
            <button type="button" class="tb-item" :disabled="!st.hasTransform" data-cmd="flatten" @click="flattenTransform(); close()"><StudioIcon name="ed-apply-transform" :size="15" class="mr-2 text-pebble-text-dim" />Apply transform to geometry</button>
            <button type="button" class="tb-item" :disabled="!st.hasTransform" data-cmd="resetTransform" @click="resetTransform(); close()"><StudioIcon name="ed-reset-transform" :size="15" class="mr-2 text-pebble-text-dim" />Reset transform</button>
          </div>
        </template>
      </Flyout>
    </div>
    <!-- align -->
    <div class="tb-group">
      <IconBtn v-for="a in ALIGN" :key="a.k" :icon="a.icon" :label="`${a.label} (${alignHint})`" :disabled="!hasGraphic" :data-cmd="'align-' + a.k" @click="align(a.k)" />
      <Flyout label="Distribute">
        <template #default="{ close }">
          <div class="w-56 flex flex-col" data-align-options>
            <button type="button" class="tb-item" :disabled="!st.distribute" data-cmd="dist-h" @click="distribute('h'); close()"><StudioIcon name="ed-dist-h" :size="15" class="mr-2 text-pebble-text-dim" />Distribute horizontal spacing</button>
            <button type="button" class="tb-item" :disabled="!st.distribute" data-cmd="dist-v" @click="distribute('v'); close()"><StudioIcon name="ed-dist-v" :size="15" class="mr-2 text-pebble-text-dim" />Distribute vertical spacing</button>
            <div class="text-2xs text-pebble-text-off px-1 pt-1">Align uses the selection's bounds; a single element aligns to the artboard. Distribute needs 3+ elements.</div>
          </div>
        </template>
      </Flyout>
    </div>
    <!-- arrange -->
    <div class="tb-group">
      <IconBtn icon="ed-front" label="Bring to front" shortcut="⇧⌘]" :disabled="!sel.length" data-cmd="front" @click="arrange('front')" />
      <IconBtn icon="ed-forward" label="Bring forward" shortcut="⌘]" :disabled="!sel.length" data-cmd="forward" @click="arrange('forward')" />
      <IconBtn icon="ed-backward" label="Send backward" shortcut="⌘[" :disabled="!sel.length" data-cmd="backward" @click="arrange('backward')" />
      <IconBtn icon="ed-back" label="Send to back" shortcut="⇧⌘[" :disabled="!sel.length" data-cmd="back" @click="arrange('back')" />
    </div>
    <!-- boolean -->
    <div class="tb-group">
      <IconBtn v-for="b in BOOL" :key="b.k" :icon="b.icon" :label="b.label" :disabled="!st.bool" :data-cmd="'bool-' + b.k" @click="booleanOp(b.k)" />
    </div>
    <!-- link -->
    <div class="tb-group">
      <IconBtn icon="ed-duplicate" label="Duplicate" shortcut="⌘D" :disabled="!hasGraphic" data-cmd="duplicate" @click="duplicate()" />
      <IconBtn icon="ed-link" label="Clone (linked <use>)" :disabled="!hasGraphic" data-cmd="clone" @click="cloneLinked()" />
      <IconBtn icon="ed-break-apart" label="Break apart (each shape of the path becomes its own element)" shortcut="⇧⌘E" :disabled="!st.breakApart" data-cmd="breakApart" @click="breakApart()" />
      <IconBtn icon="ed-unlink" label="Unlink (expand <use>)" :disabled="!st.unlink" data-cmd="unlink" @click="unlink()" />
    </div>
    <!-- node tool -->
    <div v-if="doc.tool === 'node'" class="tb-group">
      <IconBtn icon="ed-lasso" label="Lasso selection (or hold ⌥ while dragging)" :active="ed.nodeLasso" data-cmd="nodeLasso" @click="ed.nodeLasso = !ed.nodeLasso" />
      <IconBtn icon="ed-select-all" label="Select all points" shortcut="⌘A" :disabled="!ed.node.el" data-cmd="nodeSelectAll" @click="selectAllNodes()" />
      <IconBtn icon="ed-separate" label="Make the selected points a separate element" shortcut="⇧⌘E" :disabled="!nodeSel" data-cmd="separate" @click="separateSelection()" />
      <IconBtn icon="ed-node-smooth" label="Make node smooth" :disabled="!nodeSel" data-cmd="nodeSmooth" @click="setNodeType(true)" />
      <IconBtn icon="ed-node-corner" label="Make node corner" :disabled="!nodeSel" data-cmd="nodeCorner" @click="setNodeType(false)" />
      <IconBtn icon="ed-node-delete" label="Delete node" shortcut="⌫" :disabled="!nodeSel" data-cmd="nodeDelete" @click="deleteNodes()" />
    </div>
    <div class="flex-1" />
    <!-- view -->
    <div class="tb-group border-r-0">
      <IconBtn icon="zoom-out" label="Zoom out" shortcut="⌘-" data-cmd="zoomOut" @click="zoomAt(0.8)" />
      <button type="button" class="h-8 px-1.5 rounded-md text-2xs tabular-nums text-pebble-text-dim hover:bg-pebble-hover min-w-[44px]" title="Actual size (⌘1)" data-cmd="zoom100" @click="setZoom(1)">{{ zoomPct }}</button>
      <IconBtn icon="zoom-in" label="Zoom in" shortcut="⌘=" data-cmd="zoomIn" @click="zoomAt(1.25)" />
      <IconBtn icon="ed-fit" label="Fit artboard" shortcut="⌘0" data-cmd="zoomFit" @click="fitView()" />
      <IconBtn icon="ed-fit-sel" label="Zoom to selection" shortcut="⇧2" :disabled="!sel.length" data-cmd="zoomSel" @click="run('zoomSel')" />
      <IconBtn icon="ed-dock" label="Elements / Animations dock" :active="!!doc.bottomTab" data-cmd="dock" @click="doc.bottomTab = doc.bottomTab ? null : 'elements'" />
      <IconBtn icon="ed-code" label="XML source" :active="doc.xmlOpen" data-cmd="toggleXml" @click="run('toggleXml')" />
    </div>
  </div>
</template>


<style scoped>
.tb-group { display: flex; align-items: center; gap: 1px; padding: 0 6px; border-right: 1px solid rgb(var(--ui-border)); flex-shrink: 0; }
.tb-item { display: flex; align-items: center; height: 28px; padding: 0 6px; border-radius: 4px; text-align: left; color: rgb(var(--ui-text)); }
.tb-item:hover:not(:disabled) { background: rgb(var(--ui-hover)); }
.tb-item:disabled { opacity: 0.4; }
</style>
