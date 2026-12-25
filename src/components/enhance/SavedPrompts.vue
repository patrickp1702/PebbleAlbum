<script setup lang="ts">
/**
 * SavedPrompts.vue — two small icon buttons for any AI prompt box:
 *   ☆  Save prompt…   asks for a name (in-app popover — window.prompt() does not exist in
 *                     Electron) and saves EXACTLY the box's text (`text` prop: the raw textarea
 *                     value — never the identity paragraph or anything appended at generation).
 *   🔖 Saved prompts  a popover list (search when there are many): pick one to fill the box
 *                     (replacing its text, with Undo in a toast), rename or delete in place.
 * A taken name asks before overwriting. The list is app-wide (composables/useSavedPrompts).
 * Used by AI Enhance (shared + per-photo prompt), Blend's AI edit and the Album agent chat.
 */
import { computed, nextTick, onBeforeUnmount, ref } from 'vue';
import { useAppStore } from '@/stores/appStore';
import { useSavedPrompts } from '@/composables/useSavedPrompts';
import { suggestName, searchPrompts, cleanPromptText, nameKey } from '@/engine/savedPrompts';
import type { SavedPrompt } from '@shared/ipc.types';
import AppIconButton from '@/components/ui/AppIconButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppPopover from '@/components/ui/AppPopover.vue';

const props = withDefaults(defineProps<{
  /** The prompt box's current text, as typed. */
  text: string;
  /** Where it sits (data hook + popover alignment). */
  where?: string;
  align?: 'left' | 'right';
  placement?: 'top' | 'bottom';
}>(), { where: '', align: 'right', placement: 'bottom' });
const emit = defineEmits<{ (e: 'pick', text: string): void }>();

const app = useAppStore();
const store = useSavedPrompts();
const errText = (e: unknown) => String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '');

const saveHost = ref<HTMLElement | null>(null);
const listHost = ref<HTMLElement | null>(null);
const open = ref<'save' | 'list' | null>(null);
const canSave = computed(() => !!cleanPromptText(props.text));

// ── Save ────────────────────────────────────────────────────────────────────
const name = ref('');
const nameInput = ref<HTMLInputElement | null>(null);
const conflict = ref<SavedPrompt | null>(null);
const busy = ref(false);
const saveError = ref('');
/** The same text already saved under some name (a hint, not a block). */
const sameText = computed(() => store.prompts.value.find((p) => p.text === cleanPromptText(props.text)) ?? null);

async function openSave() {
  if (open.value === 'save') { open.value = null; return; }
  if (!canSave.value) return;
  open.value = 'save';
  name.value = suggestName(props.text);
  conflict.value = null; saveError.value = '';
  void store.refresh();
  await nextTick();
  nameInput.value?.focus(); nameInput.value?.select();
}
async function doSave(overwrite = false) {
  if (busy.value) return;
  busy.value = true; saveError.value = '';
  try {
    const r = await store.save(name.value, props.text, overwrite);
    if (r.ok) { open.value = null; app.toast(`Saved prompt “${r.saved?.name}”.`, 'success', 2500); return; }
    if (r.reason === 'exists') conflict.value = r.existing ?? null;
    else saveError.value = r.message ?? 'Could not save the prompt.';
  } catch (e) { saveError.value = errText(e); }
  finally { busy.value = false; }
}

// ── List ────────────────────────────────────────────────────────────────────
const query = ref('');
const searchInput = ref<HTMLInputElement | null>(null);
const shownList = computed(() => searchPrompts(store.prompts.value, query.value));
const renaming = ref<string | null>(null);
const renameDraft = ref('');
const renameConflict = ref<SavedPrompt | null>(null);
const renameInput = ref<HTMLInputElement[] | HTMLInputElement | null>(null);

async function openList() {
  if (open.value === 'list') { open.value = null; return; }
  open.value = 'list';
  query.value = ''; renaming.value = null;
  await store.refresh();
  await nextTick();
  searchInput.value?.focus();
}
function pick(p: SavedPrompt) {
  const before = props.text;
  open.value = null;
  if (before === p.text) return;
  emit('pick', p.text);
  if (cleanPromptText(before)) undoToasts.add(app.toast(`Prompt replaced with “${p.name}”.`, 'info', 6000, { label: 'Undo', run: () => emit('pick', before) }));
}
/** A pick's Undo writes back into THIS box: once the box is gone (compare window closed, panel
 *  switched) it could do nothing, so its toast goes with it. */
const undoToasts = new Set<string>();
onBeforeUnmount(() => { for (const id of undoToasts) app.dismissToast(id); });
async function startRename(p: SavedPrompt) {
  renaming.value = p.id; renameDraft.value = p.name; renameConflict.value = null;
  await nextTick();
  const el = Array.isArray(renameInput.value) ? renameInput.value[0] : renameInput.value;
  el?.focus(); el?.select();
}
async function commitRename(p: SavedPrompt, overwrite = false) {
  if (nameKey(renameDraft.value) === nameKey(p.name) && renameDraft.value.trim() === p.name) { renaming.value = null; return; }
  try {
    const r = await store.rename(p.id, renameDraft.value, overwrite);
    if (r.ok) { renaming.value = null; renameConflict.value = null; return; }
    if (r.reason === 'exists') renameConflict.value = r.existing ?? null;
    else app.toast(r.message ?? 'Could not rename the prompt.', 'error', 4000);
  } catch (e) { app.toast(errText(e), 'error', 4000); }
}
async function restore(p: SavedPrompt) {
  try {
    const r = await store.save(p.name, p.text, false);
    if (!r.ok) app.toast(r.reason === 'exists' ? `Could not restore “${p.name}”: a prompt with that name was saved meanwhile.` : `Could not restore “${p.name}”: ${r.message ?? 'unknown error'}`, 'error', 6000);
  } catch (e) { app.toast(`Could not restore “${p.name}”: ${errText(e)}`, 'error', 6000); }
}
async function del(p: SavedPrompt) {
  try {
    const r = await store.remove(p.id);
    // The Undo only needs the shared list (not this component), so it keeps working after a close.
    if (r.ok) app.toast(`Deleted “${p.name}”.`, 'info', 6000, { label: 'Undo', run: () => { void restore(p); } });
  } catch (e) { app.toast(errText(e), 'error', 4000); }
}
</script>

<template>
  <span class="inline-flex items-center" data-saved-prompts :data-where="where || undefined">
    <span ref="saveHost" class="inline-flex" data-saved-prompt-save>
      <AppIconButton icon="star" size="sm" :placement="placement" label="Save this prompt with a name" disabled-hint="Type a prompt first, then save it with a name"
                     :disabled="!canSave" :active="open === 'save'" @click="openSave" />
    </span>
    <span ref="listHost" class="inline-flex" data-saved-prompt-picker>
      <AppIconButton icon="bookmark" size="sm" :placement="placement" label="Saved prompts — pick one to fill the box" :active="open === 'list'" @click="openList" />
    </span>

    <!-- Name dialog -->
    <AppPopover v-if="open === 'save'" :anchor="saveHost" :align="align" :width="290" title="Save prompt" data-saved-prompt-name-dialog @close="open = null">
      <form class="space-y-2" @submit.prevent="doSave(false)">
        <input ref="nameInput" v-model="name" class="pa-input w-full !h-8 text-xs" maxlength="60" placeholder="Name, e.g. Golden hour portrait"
               aria-label="Prompt name" data-saved-prompt-name @input="conflict = null; saveError = ''" />
        <p class="pa-hint line-clamp-3 whitespace-pre-line rounded bg-pebble-surface-2 border border-pebble-border px-2 py-1.5" :title="text">{{ text.trim() }}</p>
        <p v-if="sameText && !conflict" class="pa-hint">Already saved as “{{ sameText.name }}”.</p>
        <p v-if="saveError" class="pa-hint text-pebble-danger">{{ saveError }}</p>
        <div v-if="conflict" class="rounded border border-pebble-warning/50 bg-pebble-warning/10 px-2 py-1.5 space-y-1.5">
          <p class="text-2xs">“{{ conflict.name }}” already exists. Replace its text with this prompt?</p>
          <div class="flex justify-end gap-1.5">
            <button type="button" class="pa-btn !h-6 !px-2" @click="conflict = null; nameInput?.focus()">Keep both — rename</button>
            <button type="button" class="pa-btn !h-6 !px-2 !border-pebble-warning text-pebble-warning" data-saved-prompt-overwrite :disabled="busy" @click="doSave(true)">Overwrite</button>
          </div>
        </div>
        <div v-else class="flex justify-end gap-1.5">
          <button type="button" class="pa-btn !h-7" @click="open = null">Cancel</button>
          <button type="submit" class="pa-btn !h-7 !bg-pebble-accent !border-pebble-accent text-pebble-on-accent" data-saved-prompt-confirm :disabled="busy || !name.trim()">
            <AppIcon name="star" :size="13" />Save
          </button>
        </div>
      </form>
    </AppPopover>

    <!-- Picker -->
    <AppPopover v-if="open === 'list'" :anchor="listHost" :align="align" :width="320" title="Saved prompts" data-saved-prompt-list @close="open = null">
      <template #aside><span class="font-normal normal-case tracking-normal tabular-nums">{{ store.prompts.value.length || '' }}</span></template>
      <div v-if="store.prompts.value.length > 6" class="relative">
        <AppIcon name="search" :size="13" class="absolute left-2 top-1/2 -translate-y-1/2 text-pebble-text-off pointer-events-none" />
        <input ref="searchInput" v-model="query" class="pa-input w-full !h-7 !pl-7 text-xs" placeholder="Search names and text" aria-label="Search saved prompts" data-saved-prompt-search />
      </div>
      <p v-if="!store.prompts.value.length" class="pa-hint py-3 text-center">
        No saved prompts yet. Type a prompt you like, then <AppIcon name="star" :size="11" class="inline -mt-0.5" /> save it with a name.
      </p>
      <p v-else-if="!shownList.length" class="pa-hint py-3 text-center">No prompt matches “{{ query }}”.</p>
      <ul v-else class="max-h-72 overflow-y-auto -mx-1 space-y-0.5" data-saved-prompt-items>
        <li v-for="p in shownList" :key="p.id" class="group rounded-md hover:bg-pebble-hover" :data-saved-prompt-item="p.name">
          <div v-if="renaming === p.id" class="px-1.5 py-1 space-y-1">
            <input ref="renameInput" v-model="renameDraft" class="pa-input w-full !h-7 text-xs" maxlength="60" aria-label="New name" data-saved-prompt-rename-input
                   @keydown.enter.prevent="commitRename(p)" @input="renameConflict = null" />
            <div v-if="renameConflict" class="flex items-center gap-1.5 text-2xs">
              <span class="flex-1 min-w-0">“{{ renameConflict.name }}” exists — replace it?</span>
              <button type="button" class="pa-btn !h-6 !px-2" @click="renaming = null">Cancel</button>
              <button type="button" class="pa-btn !h-6 !px-2 text-pebble-warning" @click="commitRename(p, true)">Replace</button>
            </div>
            <div v-else class="flex justify-end gap-1.5">
              <button type="button" class="pa-btn !h-6 !px-2" @click="renaming = null">Cancel</button>
              <button type="button" class="pa-btn !h-6 !px-2" :disabled="!renameDraft.trim()" @click="commitRename(p)">Rename</button>
            </div>
          </div>
          <div v-else class="flex items-center gap-0.5 pr-0.5">
            <button type="button" class="flex-1 min-w-0 text-left px-1.5 py-1" :title="p.text" data-saved-prompt-use @click="pick(p)">
              <span class="block text-xs font-medium truncate">{{ p.name }}</span>
              <span class="block text-2xs text-pebble-text-dim truncate">{{ p.text }}</span>
            </button>
            <button type="button" class="pa-iconbtn !h-6 !w-6 opacity-0 group-hover:opacity-100 focus:opacity-100" :aria-label="`Rename ${p.name}`" title="Rename" data-saved-prompt-rename @click="startRename(p)">
              <AppIcon name="pencil" :size="12" />
            </button>
            <button type="button" class="pa-iconbtn !h-6 !w-6 opacity-0 group-hover:opacity-100 focus:opacity-100 hover:!text-pebble-danger" :aria-label="`Delete ${p.name}`" title="Delete (Undo in the message)" data-saved-prompt-delete @click="del(p)">
              <AppIcon name="trash" :size="12" />
            </button>
          </div>
        </li>
      </ul>
      <p v-if="store.prompts.value.length" class="pa-hint border-t border-pebble-border pt-1.5">Click to use — it replaces the box's text (Undo in the message).</p>
    </AppPopover>
  </span>
</template>
