#!/bin/bash

DOTFILES="$HOME/dotfiles"
CROSSNOTE_DIR="${XDG_CONFIG_HOME:+$XDG_CONFIG_HOME/crossnote}"
CROSSNOTE_DIR="${CROSSNOTE_DIR:-$HOME/.local/state/crossnote}"

# Color definitions
RED="\e[31m"
GREEN="\e[32m"
YELLOW="\e[33m"
BLUE="\e[34m"
RESET="\e[0m"

# Tool detection: a candidate is either a command name (checked via PATH) or an absolute path (checked for existence)
check_tool() {
  local c
  for c in "$@"; do
    case "$c" in
      /*) [ -e "$c" ] && return 0 ;;
      *)  command -v "$c" >/dev/null 2>&1 && return 0 ;;
    esac
  done
  return 1
}

# Link list, each line is fully self-contained: source|target|required-tool|candidates
#   tool column empty      -> always create
#   candidates column empty -> default to the tool name itself (a simple command check)
#   candidates are ;-separated command names and/or absolute paths
read -r -d '' PAIRS <<EOF
$DOTFILES/zsh/.zshrc|$HOME/.zshrc||
$DOTFILES/bash/.bashrc|$HOME/.bashrc||
$DOTFILES/bash/.profile|$HOME/.profile||
$DOTFILES/.tmux.conf|$HOME/.tmux.conf|tmux|
$DOTFILES/.gitconfig|$HOME/.gitconfig||
$DOTFILES/.condarc|$HOME/.condarc|conda|conda;$HOME/miniconda3;$HOME/anaconda3;/opt/miniconda3;/opt/anaconda3;/opt/conda
$DOTFILES/npm/npmrc|$HOME/.config/npm/npmrc|npm|npm;node
$DOTFILES/config/btop/btop.conf|$HOME/.config/btop/btop.conf|btop|
$DOTFILES/config/btop/themes|$HOME/.config/btop/themes|btop|
$DOTFILES/config/opencode/oh-my-opencode-slim.json|$HOME/.config/opencode/oh-my-opencode-slim.json|opencode|
$DOTFILES/config/opencode/plugins-aliases.json|$HOME/.config/opencode/plugins-aliases.json|opencode|
$DOTFILES/config/opencode/plugins-disabled.json|$HOME/.config/opencode/plugins-disabled.json|opencode|
$DOTFILES/config/opencode/trellis.json|$HOME/.config/opencode/trellis.json|opencode|
$DOTFILES/config/opencode/tui.json|$HOME/.config/opencode/tui.json|opencode|
$DOTFILES/config/opencode/plugins/opencode_crd233.ts|$HOME/.config/opencode/plugins/opencode_crd233.ts|opencode|
$DOTFILES/config/opencode/plugins/crd233_lib/config.ts|$HOME/.config/opencode/plugins/crd233_lib/config.ts|opencode|
$DOTFILES/config/opencode/plugins/crd233_lib/logic.ts|$HOME/.config/opencode/plugins/crd233_lib/logic.ts|opencode|
$DOTFILES/config/opencode/plugins/crd233_lib/trellis.ts|$HOME/.config/opencode/plugins/crd233_lib/trellis.ts|opencode|
$DOTFILES/config/herdr/config.toml|$HOME/.config/herdr/config.toml|herdr|
$DOTFILES/config/pip/pip.conf|$HOME/.config/pip/pip.conf|pip|pip;pip3
$DOTFILES/config/wgetrc|$HOME/.config/wgetrc|wget|
$DOTFILES/config/fish/config.fish|$HOME/.config/fish/config.fish|fish|
$DOTFILES/config/pi/keybindings.json|$HOME/.pi/agent/keybindings.json|pi|
$DOTFILES/config/pi/extensions/statusline.ts|$HOME/.pi/agent/extensions/statusline.ts|pi|
$DOTFILES/config/pi/extensions/pi-permission-system/config.json|$HOME/.pi/agent/extensions/pi-permission-system/config.json|pi|
$DOTFILES/config/pi/extensions/pi-client-fingerprint/config.json|$HOME/.pi/agent/extensions/pi-client-fingerprint/config.json|pi|
$DOTFILES/config/pi/pi-vcc-config.json|$HOME/.pi/agent/pi-vcc-config.json|pi|
$DOTFILES/config/pi/pi-tidy-tools.json|$HOME/.pi/agent/pi-tidy-tools.json|pi|
$DOTFILES/config/pi/imagegen-auth.json|$HOME/.pi/agent/skills/openai-compatible-imagegen/auth.json|pi|
$DOTFILES/config/agy/statusline.mjs|$HOME/.gemini/antigravity-cli/statusline.mjs|agy|agy;$HOME/.gemini/antigravity-cli
$DOTFILES/config/agy/usage-lib.mjs|$HOME/.gemini/antigravity-cli/usage-lib.mjs|agy|agy;$HOME/.gemini/antigravity-cli
$DOTFILES/config/agy/agy-stats.mjs|$HOME/.gemini/antigravity-cli/agy-stats.mjs|agy|agy;$HOME/.gemini/antigravity-cli
$DOTFILES/config/agy/agy-stats.mjs|$HOME/.local/bin/agy-stats|agy|agy;$HOME/.gemini/antigravity-cli
$DOTFILES/config/agy/keybindings.json|$HOME/.gemini/antigravity-cli/keybindings.json|agy|agy;$HOME/.gemini/antigravity-cli
$DOTFILES/config/agy/skills/pi-subagent|$HOME/.gemini/config/skills/pi-subagent|agy|agy;$HOME/.gemini/antigravity-cli
$DOTFILES/config/agy/skills/agy-session-read|$HOME/.gemini/config/skills/agy-session-read|agy|agy;$HOME/.gemini/antigravity-cli
$DOTFILES/config/agy/skills/pi-session-read|$HOME/.gemini/config/skills/pi-session-read|agy|agy;$HOME/.gemini/antigravity-cli
$DOTFILES/config/crossnote/parser.js|$CROSSNOTE_DIR/parser.js||
$DOTFILES/config/crossnote/style.less|$CROSSNOTE_DIR/style.less||
$DOTFILES/.curlrc|$HOME/.curlrc|curl|
EOF

# Iterate lines in PAIRS
while IFS='|' read -r source target tool candidates; do
  # Skip empty lines
  [ -z "$source" ] && continue

  # 0. Skip if the required tool is not installed
  if [ -n "$tool" ]; then
    if [ -z "$candidates" ]; then
      cand=("$tool")
    else
      IFS=';' read -ra cand <<< "$candidates"
    fi
    if ! check_tool "${cand[@]}"; then
      printf "%b\n" "${YELLOW}Warning:${RESET} $tool not detected, skipping - $target"
      continue
    fi
  fi

  # 1. Check if Source exists
  if [ ! -e "$source" ]; then
    printf "%b\n" "${YELLOW}Warning:${RESET} Source does not exist - $source"
    continue
  fi

  # 2. Check if Target is already a Symlink (Specific Check)
  # -L checks if the file exists and is a symbolic link
  if [ -L "$target" ]; then
    printf "%b\n" "${BLUE}Skipping:${RESET} Symlink already exists - $target -> $(readlink "$target")"
    continue
  fi

  # 3. Check if Target exists but is NOT a Symlink (Regular file or Directory)
  if [ -e "$target" ]; then
    printf "%b\n" "${YELLOW}Skipping:${RESET} Target exists (Regular File/Dir) - $target"
    continue
  fi

  # 4. Ensure target dir exists
  target_dir=$(dirname "$target")
  if [ ! -d "$target_dir" ]; then
    mkdir -p "$target_dir"
  fi

  # 5. Create symlink
  if ln -s "$source" "$target"; then
    printf "%b\n" "${GREEN}Created:${RESET} $target -> $source"
  else
    printf "%b\n" "${RED}Error:${RESET} Failed to create symlink - $target"
  fi

done <<< "$PAIRS"

# --- Merge JSON config overlays into live files (see merge_json.mjs). Some
# tools own a JSON file and keep rewriting it with machine-local state, so it
# is merged instead of symlinked.
if command -v node >/dev/null 2>&1; then
  node "$DOTFILES/merge_json.mjs" || printf "%b\n" "${YELLOW}Warning:${RESET} Failed to merge JSON configs"
  node "$DOTFILES/sync_pi_headless.mjs" || printf "%b\n" "${YELLOW}Warning:${RESET} Failed to sync Pi headless profile"
else
  printf "%b\n" "${YELLOW}Warning:${RESET} node not detected, skipping JSON config merge and Pi headless sync"
fi

printf "%b\n" "${GREEN}Symlink setup completed!${RESET}"
