pendant-open() {
    emulate -L zsh
    if [[ $# != 1 || -z $1 || $1 == *[^0-9a-fA-F-]* ]]; then
        print -u2 '用法: pendant-open <会话 ID 或其前缀>'
        return 2
    fi

    if [[ -z $VSCODE_IPC_HOOK_CLI ]]; then
        print -u2 '请在 VS Code Remote 集成终端内运行 pendant-open'
        return 1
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
    local output
    output=$(code --openExternal "$uri" 2>&1) || { print -ru2 -- "$output"; return 1; }
    if [[ -n $output ]]; then
        print -ru2 -- "$output"
        return 1
    fi
    print '已向 Pendant 发送打开请求。若未显示，请检查当前工作区和“包含子文件夹会话”设置。'
}
