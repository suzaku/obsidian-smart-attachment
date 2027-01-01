# List available recipes
default:
    @just --list

# Install the git pre-commit hook that runs Biome on staged files.
precommit:
    #!/usr/bin/env bash
    set -euo pipefail
    git config core.hooksPath .githooks
    chmod +x .githooks/pre-commit
    echo "pre-commit hook installed (core.hooksPath=.githooks)"

# Symlink this repo to <vault>/.obsidian/plugins/smart-attachment and enable it.
# The directory itself must be the symlink so hot-reload can watch main.js.
link vault:
    #!/usr/bin/env bash
    set -euo pipefail

    vault={{ quote(vault) }}
    [[ -d $vault ]] || { echo "error: vault does not exist: $vault" >&2; exit 1; }
    [[ -d $vault/.obsidian ]] || { echo "error: not an Obsidian vault: $vault" >&2; exit 1; }

    src={{ quote(justfile_directory()) }}
    plugins=$vault/.obsidian/plugins
    dest=$plugins/smart-attachment
    mkdir -p "$plugins"

    # ln -sfn will not replace a real directory; it would nest the link inside it.
    if [[ -L $dest && $(readlink "$dest") == "$src" ]]; then
        :
    elif [[ -e $dest || -L $dest ]]; then
        rm -rf "$dest"
    fi
    [[ -L $dest ]] || ln -s "$src" "$dest"
    echo "linked $dest"

    # Vault name is the directory name.
    name=$(basename "$vault")
    obsidian "vault=$name" plugins:restrict off
    obsidian "vault=$name" plugin:enable id=smart-attachment filter=community 2>&1 \
        | grep -v 'already enabled' || true
