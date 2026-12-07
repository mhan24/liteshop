package service_test

import (
	"testing"

	"liteshop/internal/crypto"
)

func hashOf(t *testing.T, password string) string {
	t.Helper()
	hash, err := crypto.HashPassword(password)
	if err != nil {
		t.Fatal(err)
	}
	return hash
}
