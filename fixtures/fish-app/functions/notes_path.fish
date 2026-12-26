function notes_path --description 'Print the file of a notebook' --argument-names notebook
    # Intentional warning: never used.
    set -l extension md
    echo $NOTES_DIR/$notebook.txt
end
