'use strict';
function buildContextMenuTemplate(params = {}) {
  const editable = params.isEditable === true;
  const hasSelection = Boolean(String(params.selectionText || '').trim());
  const flags = params.editFlags || {};
  if (editable) return [
    { label: 'واگرد', role: 'undo', enabled: Boolean(flags.canUndo) },
    { label: 'ازنو', role: 'redo', enabled: Boolean(flags.canRedo) },
    { type: 'separator' },
    { label: 'برش', role: 'cut', enabled: Boolean(flags.canCut) },
    { label: 'رونوشت', role: 'copy', enabled: Boolean(flags.canCopy) },
    { label: 'جای‌گذاری', role: 'paste', enabled: Boolean(flags.canPaste) },
    { label: 'انتخاب همه', role: 'selectAll' },
  ];
  if (!hasSelection) return [];
  return [
    { label: 'رونوشت', role: 'copy', enabled: Boolean(flags.canCopy) },
    { label: 'انتخاب همه', role: 'selectAll' },
  ];
}
module.exports = { buildContextMenuTemplate };
