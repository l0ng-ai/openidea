# The notebooks that exist, by name.
complete -c note -f -n __fish_use_subcommand -a '(path basename -E $NOTES_DIR/*.txt)' -d Notebook
