# this script enhances word navigation and deletion in zsh by additionally treating
# certain characters (like '/', '-', '.', '=', brackets, and shell/URL delimiters)
# as word boundaries by replacing WORDCHARS temporarily

if [[ -z ${SPLIT_CHARS+x} ]]; then
    SPLIT_CHARS=( '/' '-' '.' '=' '?' '&' '#' ';' '(' ')' '[' ']' '{' '}' '<' '>' )
fi

# cache original and modified WORDCHARS at load time to avoid recomputing
ORIGINAL_WORDCHARS=${WORDCHARS}
MOD_WORDCHARS=$ORIGINAL_WORDCHARS
_SLASH_SPLITER_CHARS="${(j::)SPLIT_CHARS}"
() {
    local c
    for c in "${SPLIT_CHARS[@]}"; do
        MOD_WORDCHARS=${MOD_WORDCHARS//"$c"/}
    done
}

backward_edge_case() {
    emulate -L zsh
    # special-case fix for edge cases.
    # zle backward-word: `(word)+(non-word)+|` -> `|(word)+(non-word)`
    # when cursor is right after `<space><split-chars><optional-spaces>` (e.g. " --", " ./",
    # " ../", " -", " &&", " >", " ="), fall back to ORIGINAL_WORDCHARS so we don't cross
    # the space and swallow the previous word too.
    local s=$LBUFFER
    while [[ -n $s && ${s[-1]} == [[:space:]] ]]; do
        s=${s[1,-2]}
    done
    local len=${#s}
    while [[ -n $s && $_SLASH_SPLITER_CHARS == *"${s[-1]}"* ]]; do
        s=${s[1,-2]}
    done
    (( ${#s} < len )) && [[ -n $s && ${s[-1]} == [[:space:]] ]]
}
forward_edge_case() {
    emulate -L zsh
    # special-case fix for edge cases.
    # zle forward-word: `|(word)+(non-word)+` -> `(word)+(non-word)+|`
    # zle kill-word:    `|(non-word)*(word)+` -> deletes up to end of next word
    # when cursor is right before `<optional-spaces><split-chars><space>` (e.g. "&& ",
    # "-- ", "> ", "= "), fall back to ORIGINAL_WORDCHARS so kill-word doesn't cross
    # the space and swallow the next word too, and forward-word treats the operator as a word.
    local s=$RBUFFER
    while [[ -n $s && ${s[1]} == [[:space:]] ]]; do
        s=${s[2,-1]}
    done
    local len=${#s}
    while [[ -n $s && $_SLASH_SPLITER_CHARS == *"${s[1]}"* ]]; do
        s=${s[2,-1]}
    done
    (( ${#s} < len )) && [[ -n $s && ${s[1]} == [[:space:]] ]]
}

backward-word-split () {
    (( CURSOR > 0 )) || return
    if ! backward_edge_case; then
        local WORDCHARS=$MOD_WORDCHARS
    fi
    zle backward-word
}
forward-word-split () {
    (( CURSOR < ${#BUFFER} )) || return
    if ! forward_edge_case; then
        local WORDCHARS=$MOD_WORDCHARS
    fi
    zle forward-word
}
backward-kill-word-split () {
    (( CURSOR > 0 )) || return
    if ! backward_edge_case; then
        local WORDCHARS=$MOD_WORDCHARS
    fi
    zle backward-kill-word
}
forward-kill-word-split () {
    (( CURSOR < ${#BUFFER} )) || return
    if ! forward_edge_case; then
        local WORDCHARS=$MOD_WORDCHARS
    fi
    zle kill-word
}

zle -N backward-word-split
zle -N forward-word-split
zle -N backward-kill-word-split
zle -N forward-kill-word-split

# hint: use `showkey -a` to see what the sequence is
# VSCode terminal (denoted as A) may have different behavior than Windows Terminal (denoted as B). Other terminals may also differ
bindkey '\e[1;5D' backward-word-split      # jump left for a word: (`CTRL + ←` for A/B, `ALT + ←` for A)
bindkey '^[[1;3D' backward-word-split      # jumpt left for a word: (`ALT + ←` for B)
bindkey '\e[1;5C' forward-word-split       # jump right for a word: (`CTRL + →` for A/B, `ALT + →` for A)
bindkey '^[[1;3C' forward-word-split       # jump right for a word: (`ALT + →` for B)
bindkey '^[[1;5A' beginning-of-line        # jump to beginning: (`ALT + ↑` for A, `CTRL + ↑` for B)
bindkey '^[[1;3A' beginning-of-line        # jump to beginning: (`ALT + ↑` for B)
bindkey '^[[1;5B' end-of-line              # jump to end: (`ALT + ↓` for A, `CTRL + ↓` for B)
bindkey '^[[1;3B' end-of-line              # jump to end: (`ALT + ↓` for B)
bindkey '^W'      backward-kill-word-split # delete to left for a word: (`CTRL + backspace` for A)
bindkey '^H'      backward-kill-word-split # delete to left for a word: (`CTRL + backspace` for B)
bindkey '^[^?'    backward-kill-word-split # delete to left for a word: (`ALT + backspace` for A/B)
bindkey '^[d'     forward-kill-word-split  # delete to right for a word: (`CTRL + delete` for A)
bindkey '^[[3;5~' forward-kill-word-split  # delete to right for a word: (`CTRL + delete` for B)
bindkey '^[[3;3~' forward-kill-word-split  # delete to right for a word: (`ALT + delete` for A/B)
