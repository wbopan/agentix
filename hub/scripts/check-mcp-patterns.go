// Compile the advertised patterns with the same regexp package as Go MCP clients.
package main

import (
	"encoding/json"
	"fmt"
	"os"
	"regexp"
)

func main() {
	var patterns []struct{ Path, Pattern string }
	if err := json.NewDecoder(os.Stdin).Decode(&patterns); err != nil {
		panic(err)
	}
	status := 0
	for _, p := range patterns {
		if _, err := regexp.Compile(p.Pattern); err != nil {
			fmt.Fprintf(os.Stderr, "%s: %s: %v\n", p.Path, p.Pattern, err)
			status = 1
		}
	}
	os.Exit(status)
}
