function note --description 'Add a line to a notebook, or number its lines' --argument-names notebook
    set -l file (notes_path $notebook)
    set -l words $argv[2..]

    # TODO: remove a line by its number.
    if test (count $words) -gt 0
        mkdir -p (path dirname $file)
        echo "$words" >>$file
        return
    end

    set -l number 1
    while read -l line
        printf '%d. %s\n' $number $line
        set number (math $number + 1)
    end <$file
end
