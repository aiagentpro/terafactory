# ruleid: ruby-command-interpolation
system("ping -c 1 #{host}")
# ok: ruby-command-interpolation
system("ping", "-c", "1", host)
