# Re-record with: vhs docs/demo.tape  (needs vhs, ttyd and ffmpeg)
# The hidden lines mask this machine's hostname, which the certifier writes into every certificate.
Output docs/demo.gif
Set Shell "bash"
Set FontSize 15
Set Width 1200
Set Height 760
Set Padding 16
Set Theme "Dracula"
Set TypingSpeed 40ms

Hide
Type 'npm() { command npm "$@" 2>&1 | sed -l "s/@$(hostname)/@demo-host/g" | awk "/^==> The certified change/{system(\"sleep 6\")} {print; fflush()}"; }'
Enter
Type "clear"
Enter
Show

Type "npm run demo"
Sleep 600ms
Enter
Sleep 20s
