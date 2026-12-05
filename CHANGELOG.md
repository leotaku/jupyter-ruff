# Changelog

<!-- <START NEW CHANGELOG ENTRY> -->

## 0.3.2

- Improved cursor alignment performance using line-based diff.
- Fixed "Format on Save" mode also triggering formatting on autosave events.
- Fixed potential race and use-after-free bug caused by Workspace handling.
- Increased minimum supported Python version for building the extension to 3.11.

<!-- <END NEW CHANGELOG ENTRY> -->

## 0.3.1

- Added support for include, exclude and related settings.
- Disabled unwanted scroll when updating cursor position.

## 0.3.0

- Added capability to format `.py` files in addition to notebooks.
- Fixed Ruff configuration not being loaded from `pyproject.toml` files.
- Updated various dependencies to their latest versions.

## 0.2.0

- Added default-enabled setting to sort imports during formatting ("isort").
- Added formatting commands to "Edit" menu.
- Added default keyboard shortcuts for formatting commands.
- Added "Format on Save" toggle.
- Moved "Format on Run" and "Format on Save" toggles to actual settings.

## 0.1.0

Initial release
