pendant-open() {
    emulate -L zsh
    if [[ $# != 1 || -z $1 || $1 == *[^0-9a-fA-F-]* ]]; then
        print -u2 '用法: pendant-open <会话 ID 或其前缀>'
        return 2
    fi

    local root=${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/sessions
    local -a files
    local uri
    files=("$root"/*/*_"${1:l}"*.jsonl(N.))
    if (( $#files != 1 )); then
        print -u2 "匹配到 $#files 个会话，请检查 ID 或使用更长的前缀"
        return 1
    fi

    uri=$(command node -p '
        "vscode://cdervis.vscode-pi/notification?" +
        new URLSearchParams({session: process.argv[1]})
    ' "$files[1]") || return 1
    code --openExternal "$uri"
}
