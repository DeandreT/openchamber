# Sourced in the fixture's interactive shell. Only that shell remembers the
# earlier input. The command line never contains the word the runner copies.
PS1='$ '
RPROMPT=''
terminal_word=PTY
sample() {
    [ -t 0 ] && [ -t 1 ] || return 1
    terminal_word=$terminal_word$1
    size=$(stty size) || return 1
    marker=${terminal_word}R${size% *}C${size#* }
    printf '\033[2J\033[3J\033[H%s\n' "$marker"
    printf '%s\n' "$marker" > .terminal-word.next && mv .terminal-word.next .terminal-word
}
