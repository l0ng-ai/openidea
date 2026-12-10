var builder = DistributedApplication.CreateBuilder(args);

builder.AddDotnetProject("api", "../Api/Api.csproj");

builder.Build().Run();
