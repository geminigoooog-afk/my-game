#!/bin/sh
cd "$(dirname "$0")"
echo "SKY THUNDER: http://localhost:8000/index.html"
python3 -m http.server 8000
