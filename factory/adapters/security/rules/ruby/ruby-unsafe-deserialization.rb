# ruleid: ruby-unsafe-deserialization
Marshal.load(blob)
# ok: ruby-unsafe-deserialization
YAML.safe_load(text)
