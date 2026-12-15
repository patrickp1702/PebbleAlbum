/**
 * menu.ts — SVG Studio's native menu. Items that act on the document send a MenuCommand
 * to the renderer (`studio:menu`); Cut/Copy/Paste are ROLES so text inputs keep working
 * and the editor receives DOM clipboard events. Undo/Redo/Select All are commands: the
 * renderer decides (text field focused → native behaviour, else the editor).
 */
import { app, Menu, type MenuItemConstructorOptions } from 'electron';
import { CH, type MenuCommand } from '../shared/ipc';
import { mainWindow } from './state';

function send(cmd: MenuCommand): void {
  mainWindow()?.webContents.send(CH.menu, cmd);
}
const item = (label: string, cmd: MenuCommand, accelerator?: string): MenuItemConstructorOptions => ({ label, accelerator, click: () => send(cmd) });

export function buildMenu(): void {
  const isMac = process.platform === 'darwin';
  const dev = !app.isPackaged;
  const template: MenuItemConstructorOptions[] = [];
  if (isMac) {
    template.push({
      label: app.name,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    });
  }
  template.push({
    label: 'File',
    submenu: [
      item('New Tab', 'new', 'CmdOrCtrl+N'),
      item('Open…', 'open', 'CmdOrCtrl+O'),
      item('Upload Image…', 'upload', 'CmdOrCtrl+U'),
      { type: 'separator' },
      item('Save Project', 'save', 'CmdOrCtrl+S'),
      item('Save Project As…', 'saveAs', 'Shift+CmdOrCtrl+S'),
      item('Close Tab', 'closeTab', 'CmdOrCtrl+W'),
      item('Reopen Closed Tab', 'reopenTab', 'Shift+CmdOrCtrl+T'),
      { type: 'separator' },
      item('Next Tab', 'nextTab', 'Ctrl+Tab'),
      item('Previous Tab', 'prevTab', 'Ctrl+Shift+Tab'),
      { type: 'separator' },
      {
        label: 'Export',
        submenu: [item('SVG…', 'exportSvg'), item('PNG…', 'exportPng'), item('JPEG…', 'exportJpeg')],
      },
      { type: 'separator' },
      item('Add to Pebble…', 'addToPebble', 'Shift+CmdOrCtrl+P'),
      ...(isMac ? [] : [{ type: 'separator' } as MenuItemConstructorOptions, { role: 'quit' } as MenuItemConstructorOptions]),
    ],
  });
  template.push({
    label: 'Edit',
    submenu: [
      item('Undo', 'undo', 'CmdOrCtrl+Z'),
      item('Redo', 'redo', 'Shift+CmdOrCtrl+Z'),
      { type: 'separator' },
      { role: 'cut' },
      { role: 'copy' },
      { role: 'paste' },
      item('Duplicate', 'duplicate', 'CmdOrCtrl+D'),
      // No accelerator: Delete/Backspace must keep working in text fields (the editor handles the key itself).
      item('Delete', 'delete'),
      { type: 'separator' },
      item('Select All', 'selectAll', 'CmdOrCtrl+A'),
      { type: 'separator' },
      item('Group', 'group', 'CmdOrCtrl+G'),
      item('Ungroup', 'ungroup', 'Shift+CmdOrCtrl+G'),
    ],
  });
  template.push({
    label: 'View',
    submenu: [
      item('Zoom In', 'zoomIn', 'CmdOrCtrl+='),
      item('Zoom Out', 'zoomOut', 'CmdOrCtrl+-'),
      item('Zoom to Fit', 'zoomFit', 'CmdOrCtrl+0'),
      item('Actual Size (100%)', 'zoom100', 'CmdOrCtrl+1'),
      { type: 'separator' },
      item('XML Source', 'toggleXml', 'Alt+CmdOrCtrl+X'),
      item('AI Chat', 'toggleChat', 'Alt+CmdOrCtrl+C'),
      ...(dev ? [{ type: 'separator' } as MenuItemConstructorOptions, { role: 'reload' } as MenuItemConstructorOptions, { role: 'toggleDevTools' } as MenuItemConstructorOptions] : []),
      { type: 'separator' },
      { role: 'togglefullscreen' },
    ],
  });
  template.push({ role: 'windowMenu' });
  template.push({
    role: 'help',
    submenu: [
      {
        label: 'About SVG Studio',
        click: () => { void app.showAboutPanel?.(); },
      },
    ],
  });
  if (isMac) app.setAboutPanelOptions({ applicationName: 'SVG Studio', applicationVersion: app.getVersion(), credits: 'Vector art for PebbleAlbum: AI generation, tracing, editing.' });
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}
