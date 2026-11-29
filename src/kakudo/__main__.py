import argparse
from importlib.metadata import version


def main() -> None:
    parser = argparse.ArgumentParser(
        prog="kakudo",
        description="Design and compare interface mappings with traceable assumptions.",
    )
    parser.add_argument("--version", action="version", version=f"%(prog)s {version('kakudo')}")
    parser.parse_args()
    parser.print_help()


if __name__ == "__main__":
    main()
