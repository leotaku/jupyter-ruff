import {
  JupyterFrontEnd,
  JupyterFrontEndPlugin
} from '@jupyterlab/application';

import { ReadonlyPartialJSONObject } from '@lumino/coreutils';
import { ICommandPalette } from '@jupyterlab/apputils';
import { INotebookTracker, NotebookActions } from '@jupyterlab/notebook';
import { IEditorTracker } from '@jupyterlab/fileeditor';
import { ISettingRegistry } from '@jupyterlab/settingregistry';
import { CellModel } from '@jupyterlab/cells';
import { IWidgetTracker } from '@jupyterlab/apputils';
import { CodeEditor } from '@jupyterlab/codeeditor';
import { Widget } from '@lumino/widgets';

import init, { type Diagnostic } from '@astral-sh/ruff-wasm-web';

import { updateSource } from './cursor';
import { Workspace, workspaceFromEnvironment } from './workspace';

/**
 * A class to convert row and column text positions into offsets.
 */
class LocationMapper {
  private indices: number[];

  constructor(text: string) {
    this.indices = [];

    const lines = text.split('\n');
    let offset = 0;
    for (const line of lines) {
      offset += line.length + 1;
      this.indices.push(offset);
    }
  }

  maxPosition(): number {
    return this.indices.at(this.indices.length - 1) ?? 0;
  }

  convert(row: number, column: number): number {
    const [zeroRow, zeroColumn] = [row - 1, column - 1];
    const startOffset = zeroRow > 0 ? this.indices[zeroRow - 1] : 0;
    return startOffset + zeroColumn;
  }
}

/**
 * Checks wether a tracked widget type is currently selected.
 */
function isWidgetSelected(
  tracker: IWidgetTracker<Widget>,
  shell: JupyterFrontEnd.IShell
): boolean {
  return (
    tracker.currentWidget !== null &&
    tracker.currentWidget === shell.currentWidget
  );
}

/**
 * Checks whether given editor model can be formatted using Ruff.
 */
function canBeFormatted(model: CodeEditor.IModel | undefined): boolean {
  if (model instanceof CellModel && model.type !== 'code') {
    return false;
  }

  return (
    model?.mimeType === 'text/x-python' || model?.mimeType === 'text/x-ipython'
  );
}

/**
 * Applies {@see Diagnostic} fixes to text.
 */
function applyFixes(text: string, diagnostics: Diagnostic[]): string {
  const loc = new LocationMapper(text);
  let prevMinPosition = loc.maxPosition();
  const result = [];

  for (const diagnostic of diagnostics.reverse()) {
    for (const edit of diagnostic.fix?.edits.reverse() ?? []) {
      const [minPosition, maxPosition] = [
        loc.convert(edit.location.row, edit.location.column),
        loc.convert(edit.end_location.row, edit.end_location.column)
      ];

      result.push(text.slice(maxPosition, prevMinPosition));
      result.push(edit.content);

      prevMinPosition = minPosition;
    }
  }

  result.push(text.slice(0, prevMinPosition));

  return result.reverse().join('');
}

/**
 * Fixes text using the configuration of a workspace.
 */
function fix(workspace: Workspace, text: string): string {
  let diagnostics: Diagnostic[];
  try {
    diagnostics = workspace.check(text);
  } catch {
    return text;
  }

  return applyFixes(text, diagnostics);
}

/**
 * Formats text using the configuration of a workspace.
 */
function format(workspace: Workspace, text: string): string {
  try {
    return workspace.format(text).trimEnd();
  } catch {
    return text;
  }
}

/**
 * Initialization data for the jupyter-ruff extension.
 */
const plugin: JupyterFrontEndPlugin<void> = {
  id: 'jupyter-ruff:plugin',
  description:
    'A JupyterLab and Jupyter Notebook extension for formatting code with Ruff.',
  autoStart: true,
  requires: [
    ICommandPalette,
    INotebookTracker,
    IEditorTracker,
    ISettingRegistry
  ],
  activate: async (
    app: JupyterFrontEnd,
    palette: ICommandPalette,
    notebooks: INotebookTracker,
    editors: IEditorTracker,
    registry: ISettingRegistry
  ) => {
    await init();

    const settings = await registry.load('jupyter-ruff:plugin');

    let [autoFormatRunToggle, autoFormatSaveToggle, isortToggle] = [
      settings.get('format-on-run').composite as boolean,
      settings.get('format-on-save').composite as boolean,
      settings.get('sort-imports').composite as boolean
    ];

    settings.changed.connect((settings, _) => {
      [autoFormatRunToggle, autoFormatSaveToggle, isortToggle] = [
        settings.get('format-on-run').composite as boolean,
        settings.get('format-on-save').composite as boolean,
        settings.get('sort-imports').composite as boolean
      ];
    });

    // Override workspace to only emit isort diagnostics, so it can
    // emit fixable diagnostics while respecting Ruff settings.
    const overrides = { lint: { select: ['I'] } };

    let workspacePromise = Promise.resolve(new Workspace(overrides));

    for (const tracker of [notebooks, editors]) {
      tracker.currentChanged.connect((_, panelOrWidget) => {
        if (panelOrWidget) {
          workspacePromise.then(workspace => workspace.free());
          workspacePromise = workspaceFromEnvironment(
            panelOrWidget.context.path,
            app.serviceManager.contents,
            overrides
          );
        }
      });
    }

    function isortAndFormat(text: string, workspace: Workspace): string {
      const isorted = isortToggle ? fix(workspace, text) : text;
      return format(workspace, isorted);
    }

    app.commands.addCommand('jupyter-ruff:format-cell', {
      label: 'Format Cell Using Ruff',
      isEnabled: () =>
        isWidgetSelected(notebooks, app.shell) &&
        canBeFormatted(notebooks.activeCell?.model),
      isVisible: () => isWidgetSelected(notebooks, app.shell),
      execute: async function (_args: ReadonlyPartialJSONObject) {
        const workspace = await workspacePromise;
        if (
          !workspace.should_format(notebooks.currentWidget!.context.path, true)
        ) {
          return;
        }

        const formatted = isortAndFormat(
          notebooks.activeCell!.model.sharedModel.source,
          workspace
        );
        updateSource(notebooks.activeCell!.editor!, formatted);
      }
    });

    app.commands.addCommand('jupyter-ruff:format-all-cells', {
      label: 'Format All Cells Using Ruff',
      isEnabled: () => isWidgetSelected(notebooks, app.shell),
      isVisible: () => isWidgetSelected(notebooks, app.shell),
      execute: async function (_args: ReadonlyPartialJSONObject) {
        const workspace = await workspacePromise;
        if (
          !workspace.should_format(notebooks.currentWidget!.context.path, true)
        ) {
          return;
        }

        const cells = notebooks.currentWidget?.content.widgets ?? [];
        for (const cell of cells) {
          if (!canBeFormatted(cell.model)) {
            continue;
          }

          const formatted = isortAndFormat(
            cell.model.sharedModel.source!,
            workspace
          );
          if (cell.editor) {
            updateSource(cell.editor, formatted);
          } else {
            cell.model.sharedModel.setSource(formatted);
          }
        }
      }
    });

    app.commands.addCommand('jupyter-ruff:format-editor', {
      label: 'Format Editor Contents Using Ruff',
      isEnabled: () =>
        isWidgetSelected(editors, app.shell) &&
        canBeFormatted(editors.currentWidget?.content.model),
      isVisible: () => isWidgetSelected(editors, app.shell),
      execute: async function (_args: ReadonlyPartialJSONObject) {
        const workspace = await workspacePromise;
        if (
          !workspace.should_format(editors.currentWidget!.context.path, true)
        ) {
          return;
        }

        const editor = editors.currentWidget!.content.editor;
        const formatted = isortAndFormat(
          editor.model.sharedModel.source,
          workspace
        );
        updateSource(editor, formatted);
      }
    });

    app.commands.addCommand('jupyter-ruff:reload-configuration', {
      label: 'Reload Configuration Files for Ruff',
      isEnabled: () => true,
      isVisible: () => true,
      execute: function (_args: ReadonlyPartialJSONObject) {
        workspacePromise.then(workspace => workspace.free());
        workspacePromise = workspaceFromEnvironment(
          notebooks.currentWidget!.context.path,
          app.serviceManager.contents,
          overrides
        );
      }
    });

    palette.addItem({
      command: 'jupyter-ruff:format-cell',
      category: 'ruff'
    });
    palette.addItem({
      command: 'jupyter-ruff:format-all-cells',
      category: 'ruff'
    });
    palette.addItem({
      command: 'jupyter-ruff:format-editor',
      category: 'ruff'
    });
    palette.addItem({
      command: 'jupyter-ruff:reload-configuration',
      category: 'ruff'
    });

    NotebookActions.executionScheduled.connect(
      async (_, { notebook, cell }) => {
        const workspace = await workspacePromise;
        const panel = notebooks.find(widget => widget.content === notebook);
        if (!workspace.should_format(panel!.context.path, false)) {
          return;
        }

        if (!canBeFormatted(cell.model)) {
          return;
        }

        if (autoFormatRunToggle) {
          const formatted = isortAndFormat(
            cell.model.sharedModel.source!,
            workspace
          );
          updateSource(cell.editor!, formatted);
        }
      }
    );

    let isExplicitlySaving = false;
    app.commands.commandExecuted.connect(async (_, { id, result }) => {
      if (!['docmanager:save', 'docmanager:save-all'].includes(id)) {
        return;
      }
      isExplicitlySaving = true;
      await result;
      isExplicitlySaving = false;
    });

    notebooks.currentChanged.connect(async (_, panel) => {
      panel?.context.saveState.connect(async (_, state) => {
        if (state !== 'started' || !isExplicitlySaving) {
          return;
        }

        const workspace = await workspacePromise;
        if (!workspace.should_format(panel!.context.path, false)) {
          return;
        }

        if (autoFormatSaveToggle) {
          for (const cell of panel.content.widgets) {
            if (!canBeFormatted(cell.model)) {
              continue;
            }

            const formatted = isortAndFormat(
              cell.model.sharedModel.source!,
              workspace
            );
            if (cell.editor) {
              updateSource(cell.editor, formatted);
            } else {
              cell.model.sharedModel.setSource(formatted);
            }
          }
        }
      });
    });
    editors.currentChanged.connect(async (_, widget) => {
      widget?.context.saveState.connect(async (_, state) => {
        if (state !== 'started' || !isExplicitlySaving) {
          return;
        }

        const workspace = await workspacePromise;
        if (!workspace.should_format(widget.context.path, false)) {
          return;
        }

        if (autoFormatSaveToggle && canBeFormatted(widget?.content.model)) {
          const formatted = isortAndFormat(
            widget.content.model.sharedModel.source,
            workspace
          );
          updateSource(widget.content.editor, formatted);
        }
      });
    });
  }
};

export default plugin;
