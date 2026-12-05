"""Path boundaries for the capture store and its Windows decoder."""
import os
from pathlib import Path


_EXTENDED = '\\\\?\\'
_EXTENDED_UNC = _EXTENDED + 'UNC\\'


def capture_root(path):
    root = Path(path).resolve()
    value = str(root)
    if os.name != 'nt' or value.startswith(_EXTENDED):
        return root
    # The import adds nested result and temporary filenames. Python needs
    # this prefix when they exceed MAX_PATH and Windows long paths are disabled.
    if value.startswith('\\\\'):
        return Path(_EXTENDED_UNC + value[2:])
    return Path(_EXTENDED + value)


def decoder_path(path):
    # Wireshark's Windows file wrappers handle long paths with ordinary native
    # spelling. Passing the extended prefix misidentifies the input filename.
    value = str(path)
    if os.name == 'nt':
        if value.startswith(_EXTENDED_UNC):
            return '\\\\' + value[len(_EXTENDED_UNC):]
        if value.startswith(_EXTENDED):
            return value[len(_EXTENDED):]
    return value
