"""Use the local board API for the engine runtime's --refresh callback."""
import sys

from bootstrap import refresh

if __name__ == "__main__":
    if sys.argv[1:] != ["--refresh"]:
        raise SystemExit("Expected --refresh")
    refresh(local=True)
