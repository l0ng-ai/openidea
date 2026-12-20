package ai.openidea.android.preview;

import com.android.ide.common.rendering.api.AssetRepository;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;

public final class AssetRepositoryImpl extends AssetRepository {
    private final List<Path> assetDirs;

    public AssetRepositoryImpl(List<Path> assetDirs) {
        this.assetDirs = new ArrayList<>();
        if (assetDirs != null) {
            for (Path dir : assetDirs) {
                if (dir != null && Files.isDirectory(dir)) {
                    this.assetDirs.add(dir);
                }
            }
        }
    }

    @Override
    public boolean isSupported() {
        return true;
    }

    @Override
    public InputStream openAsset(String path, int mode) throws IOException {
        if (path == null || path.isEmpty()) {
            return null;
        }
        String normalized = path.startsWith("/") ? path.substring(1) : path;
        for (Path dir : assetDirs) {
            Path candidate = dir.resolve(normalized).normalize();
            if (candidate.startsWith(dir.normalize()) && Files.isRegularFile(candidate)) {
                return Files.newInputStream(candidate);
            }
        }
        return null;
    }

    @Override
    public InputStream openNonAsset(int cookie, String path, int mode) throws IOException {
        if (path == null || path.isEmpty()) {
            return null;
        }
        File file = new File(path);
        if (file.isFile()) {
            return new FileInputStream(file);
        }
        return null;
    }

    @Override
    public boolean isFileResource(String path) {
        return path != null && !path.isEmpty() && new File(path).isFile();
    }
}
