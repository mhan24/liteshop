//go:build !fullstack

package web

import "io/fs"

// Dist 在默认构建下不嵌入前端：本地开发由两个 Vite dev server 提供页面，
// Go 进程只承载 API。
func Dist() (fs.FS, bool) { return nil, false }
