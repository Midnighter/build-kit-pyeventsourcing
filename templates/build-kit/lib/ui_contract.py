"""
Print the UI contract of one endpoint from ``docs/openapi.json``.

Run from the project root, after ``hatch run docs:openapi``::

    hatch run docs:python -- .build-kit/lib/ui_contract.py <operationId> <slice.json>

The contract is the endpoint's OpenAPI operation, keyed by its path, without its tags
and with every schema reference inlined. A ``POST`` must take exactly the fields of the
slice's command, in its body and path, and a ``GET`` must return exactly the fields of
its read model. Otherwise the script names the differences and exits 1.
"""

# Project ruff checks reach .build-kit/, which is not project code or a package.
# ruff: noqa: CPY001, INP001

import argparse
import json
import sys
from pathlib import Path
from typing import Any

import yaml

SPEC_PATH = Path("docs/openapi.json")
SCHEMA_PREFIX = "#/components/schemas/"


def find_operation(
    spec: dict[str, Any],
    operation_id: str,
) -> tuple[str, str, dict[str, Any]]:
    """Return the path, method and body of the operation named ``operation_id``."""
    matches = [
        (path, method, operation)
        for path, operations in spec["paths"].items()
        for method, operation in operations.items()
        if operation.get("operationId") == operation_id
    ]
    if len(matches) != 1:
        found = ", ".join(f"{method.upper()} {path}" for path, method, _ in matches)
        sys.exit(
            f"{SPEC_PATH}: expected one operation with operationId {operation_id!r}, "
            f"found {found or 'none'}",
        )
    return matches[0]


def inline(node: Any, schemas: dict[str, Any]) -> Any:  # noqa: ANN401
    """Copy ``node``, replacing every schema reference with the schema itself."""
    if isinstance(node, list):
        return [inline(item, schemas) for item in node]
    if not isinstance(node, dict):
        return node
    copy = {key: inline(value, schemas) for key, value in node.items() if key != "$ref"}
    if "$ref" not in node:
        return copy
    # Keys next to a reference, such as a field's description, override the schema's.
    name = node["$ref"].removeprefix(SCHEMA_PREFIX)
    return {**inline(schemas[name], schemas), **copy}


def api_names(method: str, operation: dict[str, Any]) -> set[str]:
    """Return the field names of an inlined operation."""
    if method == "post":
        content = operation.get("requestBody", {}).get("content", {})
        schema = content.get("application/json", {}).get("schema", {})
        path_names = {
            parameter["name"]
            for parameter in operation.get("parameters", [])
            if parameter["in"] == "path"
        }
        return path_names | set(schema.get("properties", {}))
    schema = operation["responses"]["200"]["content"]["application/json"]["schema"]
    # A collection view returns a list, whose items carry the read model's fields.
    return set(schema.get("items", schema).get("properties", {}))


def main() -> None:
    """Print the contract, or exit 1 if it cannot be published."""
    parser = argparse.ArgumentParser(description="Print one endpoint's UI contract.")
    parser.add_argument("operation_id", metavar="operationId")
    parser.add_argument("slice_path", metavar="slice.json", type=Path)
    args = parser.parse_args()

    spec = json.loads(SPEC_PATH.read_text(encoding="utf-8"))
    path, method, operation = find_operation(spec, args.operation_id)
    operation = inline(operation, spec.get("components", {}).get("schemas", {}))
    operation.pop("tags", None)

    kind = "commands" if method == "post" else "readmodels"
    elements = json.loads(args.slice_path.read_text(encoding="utf-8"))[kind]
    if len(elements) != 1:
        sys.exit(f"{args.slice_path}: expected one of {kind}, found {len(elements)}")

    expected = {field["name"] for field in elements[0]["fields"]}
    actual = api_names(method, operation)
    if actual != expected:
        missing = ", ".join(sorted(expected - actual)) or "none"
        extra = ", ".join(sorted(actual - expected)) or "none"
        sys.exit(
            f"{method.upper()} {path} does not match the fields of {kind} in "
            f"{args.slice_path}\n"
            f"  missing from the API: {missing}\n"
            f"  extra in the API: {extra}",
        )

    contract = yaml.safe_dump(
        {path: {method: operation}},
        allow_unicode=True,
        indent=2,
        sort_keys=False,
    )
    sys.stdout.write(f"```yaml ui-contract\n{contract}```\n")


if __name__ == "__main__":
    main()
