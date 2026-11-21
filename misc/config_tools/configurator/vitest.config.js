import {defineConfig} from 'vitest/config'
import vue from '@vitejs/plugin-vue'
import path from 'path'

export default defineConfig({
    plugins: [vue()],
    resolve: {
        extensions: ['.mjs', '.js', '.ts', '.jsx', '.tsx', '.json', '.vue'],
        alias: {
            '@': path.resolve(__dirname, 'src'),
            '@lljj/vjsf-utils': path.resolve(__dirname, 'third_party/vue-json-schema-form/utils')
        }
    },
    test: {
        environment: 'jsdom',
        include: ['tests/frontend/**/*.spec.{js,ts}']
    }
})
