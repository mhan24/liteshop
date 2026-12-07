//go:build fullstack

package web

import (
	"embed"
	"io/fs"
)

//go:embed all:dist/shop all:dist/admin
var embedded embed.FS

// Dist 返回嵌入的双 SPA 构建产物，根目录下是 shop/ 与 admin/。
func Dist() (fs.FS, bool) {
	sub, err := fs.Sub(embedded, "dist")
	if err != nil {
		panic(err) // 目录由 go:embed 保证存在
	}
	return sub, true
}
